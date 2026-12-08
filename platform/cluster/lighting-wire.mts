import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { observationAddress } from './device-observation.mts';

const outcomes = ['notClaimed', 'notAuthorized', 'verified', 'uncertain'] as const;
type Outcome = typeof outcomes[number];
const evidenceByOutcome = {
  notClaimed: ['noClaim'], notAuthorized: ['beginDenied'], verified: ['observedExpected'],
  uncertain: ['beginUnconfirmed', 'notSent', 'writeUnverified', 'observedExpected', 'observedDifferent'],
} satisfies Record<Outcome, readonly string[]>;
export type LightingCredentials = { origin: string; home: string; node: string; publishableKey: string; accessToken: string };
export type LightingTarget = { deviceId: string; vendorRef: string; address: string };
export type LightingPlan = Parameters<ControlPlane['lightingPowerClaim']>[2];
export type LightingExecutionReceipt = { outcome: Outcome; occurrenceUtc: string | null; evidence: string; timingsMs: Record<string, unknown> };

export async function openLightingWorker(executable: string, signal: AbortSignal, env: NodeJS.ProcessEnv = process.env) {
  signal.throwIfAborted();
  const worker = spawn(executable, ['--homehub-power-worker'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal, env,
  });
  let active = true;
  let pending: ((line?: string) => void) | null = null;
  const messages = createInterface({ input: worker.stdout, crlfDelay: Infinity });
  function failed() {
    active = false;
    pending?.();
    if (worker.exitCode === null) worker.kill();
  }
  const closed = new Promise<void>(resolve => worker.once('close', () => {
    active = false;
    pending?.();
    messages.close();
    resolve();
  }));
  worker.on('error', failed);
  worker.stdin.on('error', failed);
  messages.on('line', line => {
    if (pending && Buffer.byteLength(line) <= 4096) pending(line);
    else failed();
  });

  function exchange(payload?: string) {
    if (!active || pending) throw new Error('Lighting worker is unavailable or busy');
    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(failed, payload === undefined ? 12000 : 25000);
      pending = line => {
        clearTimeout(timeout);
        pending = null;
        if (line === undefined) return reject(new Error('Lighting worker was unavailable'));
        try { resolve(JSON.parse(line)); }
        catch { failed(); reject(new Error('Invalid Lighting worker response')); }
      };
      if (payload !== undefined) worker.stdin.write(payload + '\n');
    });
  }

  async function request(target: LightingTarget, credentials: LightingCredentials | null, plan: LightingPlan | null) {
    if (!isUuid(target.deviceId) || !/^0x[a-f0-9]{1,32}$/.test(target.vendorRef)) {
      throw new Error('Invalid Lighting execution identity');
    }
    const payload = JSON.stringify({ deviceId: target.deviceId, vendorRef: target.vendorRef,
      address: observationAddress(target.address), credentials, plan });
    if (Buffer.byteLength(payload) >= 16 * 1024) throw new Error('Lighting worker input exceeded its limit');
    const response = jsonObject(await exchange(payload));
    if (response.state === 'unavailable') throw new Error('Lighting target or coordinator was unavailable');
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
    get active() { return active; },
    async inspect(target: LightingTarget) {
      const { mainPower } = document(await request(target, null, null), ['mainPower']);
      if (typeof mainPower !== 'boolean') throw new Error('Invalid Lighting worker observation');
      return mainPower;
    },
    async dispatch(target: LightingTarget, credentials: LightingCredentials, plan: LightingPlan): Promise<LightingExecutionReceipt> {
      const { outcome, occurrenceUtc, evidence, timingsMs } = document(await request(target, credentials, plan),
        ['outcome', 'occurrenceUtc', 'evidence', 'timingsMs']);
      if (!outcomes.includes(outcome as Outcome) || typeof evidence !== 'string' ||
          !evidenceByOutcome[outcome as Outcome].includes(evidence) ||
          (outcome === 'notClaimed' ? occurrenceUtc !== null :
            typeof occurrenceUtc !== 'string' || !Number.isFinite(Date.parse(occurrenceUtc)))) {
        throw new Error('Invalid Lighting execution result');
      }
      const timings = document(timingsMs, ['preflight', 'claim', 'begin', 'wire', 'finish']);
      if (Object.values(timings).some(value => value !== null &&
          (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 25000))) {
        throw new Error('Invalid Lighting execution timings');
      }
      return { outcome: outcome as Outcome, occurrenceUtc: occurrenceUtc as string | null, evidence, timingsMs: timings };
    },
    async close() {
      failed();
      await closed;
    },
  };
}
