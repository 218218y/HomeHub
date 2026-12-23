import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { observationAddress } from './device-observation.mts';

const outcomes = ['notClaimed', 'notAuthorized', 'verified', 'uncertain'] as const;
type Outcome = (typeof outcomes)[number];
const evidenceByOutcome = {
  notClaimed: ['noClaim'],
  notAuthorized: ['beginDenied'],
  verified: ['observedExpected'],
  uncertain: ['beginUnconfirmed', 'notSent', 'writeUnverified', 'observedExpected', 'observedDifferent'],
} satisfies Record<Outcome, readonly string[]>;
export type LightingCredentials = {
  origin: string;
  home: string;
  node: string;
  publishableKey: string;
  accessToken: string;
};
export type LightingTarget = { deviceId: string; vendorRef: string; address: string };
export type LightingPlan = Parameters<ControlPlane['lightingPowerClaim']>[2];
export type LightingExecutionReceipt = {
  outcome: Outcome;
  occurrenceUtc: string | null;
  evidence: string;
  timingsMs: Record<string, unknown>;
};

export async function openLightingWorker(
  executable: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
) {
  signal.throwIfAborted();
  const worker = spawn(executable, ['--homehub-power-worker'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
    env,
  });
  return connectLightingWorker(worker);
}

// One transport implementation for the installed process and isolated protocol tests.
export async function connectLightingWorker(worker: ChildProcessByStdio<Writable, Readable, null>) {
  let active = true;
  let pending: ((line?: string) => void) | null = null;
  const maxFrame = 4096;
  let frame = Buffer.alloc(0);
  function failed() {
    active = false;
    pending?.();
    if (worker.exitCode === null) worker.kill();
  }
  const closed = new Promise<void>(resolve =>
    worker.once('close', () => {
      active = false;
      pending?.();
      resolve();
    }),
  );
  worker.on('error', failed);
  worker.stdin.on('error', failed);
  worker.stdout.on('error', failed);
  worker.stdout.on('end', failed);
  worker.stdout.on('data', (chunk: Buffer) => {
    if (!active) return;
    // Limit bytes before buffering, including a possible CR and LF. No
    // unbounded readline buffer, implicit replacement characters or EOF frame.
    if (!pending || frame.length + chunk.length > maxFrame + 2) {
      failed();
      return;
    }
    frame = Buffer.concat([frame, chunk]);
    const end = frame.indexOf(10);
    if (end < 0) {
      if (frame.length > maxFrame && !(frame.length === maxFrame + 1 && frame.at(-1) === 13)) failed();
      return;
    }
    if (end !== frame.length - 1) {
      failed();
      return;
    }
    const payload = frame.subarray(0, end - (frame[end - 1] === 13 ? 1 : 0));
    if (payload.length > maxFrame) {
      failed();
      return;
    }
    let line: string;
    try {
      line = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
    } catch {
      failed();
      return;
    }
    frame = Buffer.alloc(0);
    pending(line);
  });

  function exchange(payload?: string) {
    if (!active || pending) throw new Error('Lighting worker is unavailable or busy');
    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(failed, payload === undefined ? 12000 : 25000);
      pending = line => {
        clearTimeout(timeout);
        pending = null;
        if (line === undefined) return reject(new Error('Lighting worker was unavailable'));
        try {
          resolve(JSON.parse(line));
        } catch {
          failed();
          reject(new Error('Invalid Lighting worker response'));
        }
      };
      if (payload !== undefined) {
        try {
          worker.stdin.write(payload + '\n', error => {
            if (error) failed();
          });
        } catch {
          failed();
        }
      }
    });
  }

  async function request(target: LightingTarget, credentials: LightingCredentials | null, plan: LightingPlan | null) {
    if (!isUuid(target.deviceId) || !/^0x[a-f0-9]{1,32}$/.test(target.vendorRef)) {
      throw new Error('Invalid Lighting execution identity');
    }
    const payload = JSON.stringify({
      deviceId: target.deviceId,
      vendorRef: target.vendorRef,
      address: observationAddress(target.address),
      credentials,
      plan,
    });
    if (Buffer.byteLength(payload) >= 16 * 1024) throw new Error('Lighting worker input exceeded its limit');
    let response;
    try {
      response = jsonObject(await exchange(payload));
    } catch (error) {
      failed();
      throw error;
    }
    if (response.state === 'unavailable' && Object.keys(response).length === 1) {
      throw new Error('Lighting target or coordinator was unavailable');
    }
    return response;
  }

  try {
    const { state } = document(await exchange(), ['state']);
    if (state !== 'ready') throw new Error('Lighting worker did not reserve local hardware');
  } catch (error) {
    failed();
    await closed;
    throw error;
  }
  return {
    get active() {
      return active;
    },
    async inspect(target: LightingTarget) {
      const response = await request(target, null, null);
      try {
        const { mainPower } = document(response, ['mainPower']);
        if (typeof mainPower !== 'boolean') throw new Error('Invalid Lighting worker observation');
        return mainPower;
      } catch (error) {
        failed();
        throw error;
      }
    },
    async dispatch(
      target: LightingTarget,
      credentials: LightingCredentials,
      plan: LightingPlan,
    ): Promise<LightingExecutionReceipt> {
      const response = await request(target, credentials, plan);
      try {
        const { outcome, occurrenceUtc, evidence, timingsMs } = document(response, [
          'outcome',
          'occurrenceUtc',
          'evidence',
          'timingsMs',
        ]);
        // Worker v4 echoes the exact requested UTC timestamp, including
        // microseconds. Date.parse alone silently collapses different instants.
        if (
          !outcomes.includes(outcome as Outcome) ||
          typeof evidence !== 'string' ||
          !evidenceByOutcome[outcome as Outcome].includes(evidence) ||
          (outcome === 'notClaimed' ? occurrenceUtc !== null : occurrenceUtc !== plan.occurrenceUtc)
        ) {
          throw new Error('Invalid Lighting execution result');
        }
        const timings = document(timingsMs, ['preflight', 'claim', 'begin', 'wire', 'finish']);
        if (
          Object.values(timings).some(
            value =>
              value !== null &&
              (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 25000),
          )
        ) {
          throw new Error('Invalid Lighting execution timings');
        }
        return {
          outcome: outcome as Outcome,
          occurrenceUtc: occurrenceUtc as string | null,
          evidence,
          timingsMs: timings,
        };
      } catch (error) {
        failed();
        throw error;
      }
    },
    async close() {
      failed();
      await closed;
    },
  };
}
