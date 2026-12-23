import { promises as fs } from 'node:fs';
import { optional, write } from '../paths.mts';
import type { ShadowAgent } from './agent.mts';
import { ControlPlane, isUuid, projectOrigin } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { observationAddress } from './device-observation.mts';
import { openLightingWorker } from './lighting-wire.mts';
import type { LightingExecutionReceipt } from './lighting-wire.mts';
import { schedulePreview } from './schedule-preview.mts';

type Scope = {
  format: 1;
  origin: string;
  home: string;
  node: string;
  deviceId: string;
  vendorRef: string;
  revision: number;
  address: string;
};
type Start = { stamp: number; occurrenceUtc: string; power: boolean };
type Plan = { key: string; through: number; due: Start[] };
const dispatchWindow = 12000;
const clockTolerance = 1000;
const occurrenceMinute = (stamp: number) => Math.floor(stamp / 60000);
const planKey = (plan: { catalog: { cursor: number }; definitions: { cursor: number } }) =>
  plan.catalog.cursor + '/' + plan.definitions.cursor;
type Runtime = { buildId: string; executable: () => Promise<string> };
type Outcome =
  | 'disabled'
  | 'configurationError'
  | 'waitingForSync'
  | 'waitingForApproval'
  | 'checkingDevice'
  | 'deviceUnavailable'
  | 'maintenance'
  | 'ready'
  | 'uncertain';
const hardware = { open: openLightingWorker, preview: schedulePreview };

function pilotScope(value: unknown): Scope {
  const row = document(value, ['format', 'origin', 'home', 'node', 'deviceId', 'vendorRef', 'revision', 'address']);
  if (
    row.format !== 1 ||
    !isUuid(row.home) ||
    !isUuid(row.node) ||
    !isUuid(row.deviceId) ||
    typeof row.vendorRef !== 'string' ||
    !/^0x[a-f0-9]{1,32}$/.test(row.vendorRef) ||
    typeof row.revision !== 'number' ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    typeof row.address !== 'string'
  )
    throw new Error('Invalid local Lighting pilot configuration');
  const origin = projectOrigin(row.origin);
  if (!origin.startsWith('https://')) throw new Error('Lighting pilot requires an HTTPS coordinator');
  return {
    format: 1,
    origin,
    home: row.home,
    node: row.node,
    deviceId: row.deviceId,
    vendorRef: row.vendorRef,
    revision: row.revision,
    address: observationAddress(row.address),
  };
}

export function lightingStarts(operations: unknown[], target: string) {
  return operations
    .flatMap((value): Start[] => {
      const row = document(value, [
        'deviceId',
        'occurrenceUtc',
        'action',
        'dispatchDeadlineUtc',
        'startGraceSeconds',
        'members',
      ]);
      if (
        row.deviceId !== target ||
        typeof row.occurrenceUtc !== 'string' ||
        !row.action ||
        typeof row.action !== 'object' ||
        Array.isArray(row.action) ||
        Object.keys(row.action).length !== 1 ||
        !('main_power' in row.action) ||
        typeof row.action.main_power !== 'boolean'
      )
        return [];
      const stamp = Date.parse(row.occurrenceUtc);
      return Number.isFinite(stamp) ? [{ stamp, occurrenceUtc: row.occurrenceUtc, power: row.action.main_power }] : [];
    })
    .sort((left, right) => left.stamp - right.stamp);
}

export class LightingPilot {
  #file: string;
  #agent: Pick<ShadowAgent, 'lightingContext'>;
  #runtime: () => Promise<Runtime | null>;
  #hardware: typeof hardware;
  #scope: Scope | null = null;
  #state: Outcome = 'disabled';
  #worker: Awaited<ReturnType<typeof openLightingWorker>> | null = null;
  #workerBuild: string | null = null;
  #workerSignal = new AbortController();
  #checkAfter = 0;
  #checkedRevision: number | null = null;
  #lastResult: LightingExecutionReceipt | null = null;
  #plan: Plan | null = null;
  #clockOffset: number | null = null;
  #closing = false;
  #work: Promise<unknown> | null = null;
  #closeWork: Promise<void> | null = null;
  // The authority keys execution by device and UTC minute, independent of plan revision.
  #settled = new Map<number, number>();

  constructor(
    file: string,
    agent: Pick<ShadowAgent, 'lightingContext'>,
    runtime: () => Promise<Runtime | null>,
    tools = hardware,
  ) {
    this.#file = file;
    this.#agent = agent;
    this.#runtime = runtime;
    this.#hardware = tools;
  }

  get configured() {
    return this.#scope !== null;
  }

  #context(scope: Scope) {
    const context = this.#agent.lightingContext(scope.deviceId);
    if (
      !context ||
      context.device.vendorRef !== scope.vendorRef ||
      context.device.revision < scope.revision ||
      context.credentials.origin !== scope.origin ||
      context.credentials.home !== scope.home ||
      context.credentials.node !== scope.node
    )
      return null;
    return context;
  }

  #one<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closing || this.#work) return Promise.reject(new Error('Lighting pilot is closing or busy'));
    const work = Promise.resolve()
      .then(task)
      .finally(() => {
        this.#work = null;
      });
    this.#work = work;
    return work;
  }

  #clockMatches() {
    return this.#clockOffset !== null && Math.abs(Date.now() - performance.now() - this.#clockOffset) < clockTolerance;
  }

  status(maintenance = false) {
    const scope = this.#scope;
    const context = scope && this.#context(scope);
    const state =
      scope && (maintenance || this.#closing) ? 'maintenance' : scope && !context ? 'waitingForSync' : this.#state;
    return {
      state,
      deviceId: scope?.deviceId ?? null,
      lastResult: this.#lastResult,
      writeReady: Boolean(
        scope &&
        this.#plan &&
        state === 'ready' &&
        this.#worker?.active &&
        context &&
        this.#plan.key === planKey(context.plan) &&
        Date.now() < this.#plan.through &&
        this.#clockMatches() &&
        context.device.revision === this.#checkedRevision &&
        performance.now() < this.#checkAfter,
      ),
    };
  }

  async load() {
    try {
      const saved = await optional(this.#file, null);
      if (saved !== null) {
        this.#scope = pilotScope(saved);
        this.#state = 'waitingForSync';
      }
    } catch {
      this.#state = 'configurationError';
    }
  }

  enable(deviceId: string, address: string) {
    return this.#one(() => this.#enable(deviceId, address));
  }

  async #enable(deviceId: string, address: string) {
    if (this.#scope || this.#closing) throw new Error('Disable the current Lighting pilot first');
    const runtime = await this.#runtime();
    if (!runtime) throw new Error('Lighting recovery must finish before enabling the pilot');
    const context = this.#agent.lightingContext(deviceId);
    if (!context) throw new Error('Synchronize an approved installation before enabling the Lighting pilot');
    const { origin, home, node } = context.credentials;
    const scope = pilotScope({
      format: 1,
      origin,
      home,
      node,
      deviceId,
      address,
      vendorRef: context.device.vendorRef,
      revision: context.device.revision,
    });
    const api = new ControlPlane(context.credentials);
    let readiness = await api.lightingPowerReadiness(node, deviceId, scope.revision);
    if (readiness === 'unapproved') throw new Error('Owner approval is required for this device and revision');
    const worker = await this.#hardware.open(await runtime.executable(), this.#workerSignal.signal);
    try {
      await worker.inspect(scope);
      if (this.#context(scope)?.device.revision !== scope.revision)
        throw new Error('Lighting catalog changed during readiness checks');
      if (readiness === 'ready') readiness = await api.lightingPowerReadiness(node, deviceId, scope.revision, true);
      if (readiness === 'unapproved' || this.#context(scope)?.device.revision !== scope.revision) {
        throw new Error('Lighting approval changed during preflight');
      }
      if (this.#closing) throw new Error('Lighting pilot is closing');
      await write(this.#file, scope);
    } catch (error) {
      await worker.close();
      throw error;
    }
    this.#scope = scope;
    this.#worker = worker;
    this.#workerBuild = runtime.buildId;
    this.#state = readiness;
    this.#checkedRevision = readiness === 'ready' ? scope.revision : null;
    this.#checkAfter = readiness === 'ready' ? performance.now() + 15000 : 0;
    return this.status();
  }

  disable() {
    return this.#one(async () => {
      await fs.rm(this.#file, { force: true });
      this.#scope = null;
      this.#state = 'disabled';
      this.#lastResult = null;
      this.#settled.clear();
      await this.#releaseWorker();
    });
  }

  close() {
    this.#closing = true;
    // Do not kill a worker while it is confirming an issued physical write.
    // The worker exchange already has a hard timeout; the coordinator ledger
    // remains authoritative if the process is interrupted or a receipt is lost.
    return (this.#closeWork ??= (async () => {
      await this.#work?.catch(() => {});
      this.#workerSignal.abort();
      await this.#releaseWorker();
    })());
  }

  async #releaseWorker() {
    const worker = this.#worker;
    this.#worker = null;
    this.#workerBuild = null;
    this.#plan = null;
    this.#checkAfter = 0;
    this.#checkedRevision = null;
    await worker?.close();
  }

  inspect(deviceId: string, address: string) {
    const scope = this.#scope;
    if (!scope || deviceId !== scope.deviceId || !this.#worker?.active || !this.#context(scope)) return null;
    const worker = this.#worker;
    return this.#one(() => worker.inspect({ ...scope, address }));
  }

  async tick() {
    if (this.#closing || this.#work || !this.#scope) return;
    await this.#one(() => this.#tick());
  }

  async #tick() {
    const scope = this.#scope;
    if (!scope || this.#closing) return;
    const runtime = await this.#runtime().catch(() => null);
    if (this.#closing) return;
    if (!runtime) {
      this.#state = 'maintenance';
      await this.#releaseWorker();
      return;
    }
    if (this.#worker && (!this.#worker.active || this.#workerBuild !== runtime.buildId)) await this.#releaseWorker();
    const context = this.#context(scope);
    if (!context) {
      this.#state = 'waitingForSync';
      this.#checkAfter = 0;
      return;
    }
    const now = Date.now();
    const mono = performance.now();
    const offset = now - mono;
    if (!this.#clockMatches()) this.#plan = null;
    for (const [minute, until] of this.#settled) if (mono >= until) this.#settled.delete(minute);
    this.#clockOffset = offset;
    try {
      const revision = context.device.revision;
      if (mono >= this.#checkAfter || !this.#worker?.active || this.#checkedRevision !== revision) {
        this.#state = 'waitingForApproval';
        this.#checkAfter = 0;
        const api = new ControlPlane(context.credentials);
        const readiness = await api.lightingPowerReadiness(scope.node, scope.deviceId, revision);
        if (this.#closing || this.#context(scope)?.device.revision !== revision || readiness === 'unapproved') return;
        if (readiness === 'uncertain') {
          this.#state = 'uncertain';
          return;
        }
        this.#state = 'checkingDevice';
        this.#worker = this.#worker?.active
          ? this.#worker
          : await this.#hardware.open(await runtime.executable(), this.#workerSignal.signal);
        this.#workerBuild = runtime.buildId;
        await this.#worker.inspect(scope);
        if (this.#closing || this.#context(scope)?.device.revision !== revision) return;
        const observed = await api.lightingPowerReadiness(scope.node, scope.deviceId, revision, true);
        if (this.#closing || this.#context(scope)?.device.revision !== revision) return;
        if (observed !== 'ready') {
          this.#state = observed === 'uncertain' ? 'uncertain' : 'waitingForApproval';
          return;
        }
        this.#checkedRevision = revision;
        this.#checkAfter = performance.now() + 15000;
      }
      this.#state = 'ready';
      const key = planKey(context.plan);
      if (this.#plan?.key !== key || now >= this.#plan.through - 5000) {
        const through = now + 300000;
        const plan = await this.#hardware.preview(await runtime.executable(), {
          ...context.plan,
          afterUtc: new Date(now - dispatchWindow - 1).toISOString(),
          throughUtc: new Date(through).toISOString(),
        });
        this.#plan = { key, through, due: lightingStarts(plan.operations, scope.deviceId) };
      }
      const current = this.#context(scope);
      if (
        !current ||
        planKey(current.plan) !== key ||
        current.device.revision !== this.#checkedRevision ||
        this.#closing
      )
        return;
      if (!this.#clockMatches()) {
        this.#plan = null;
        return;
      }
      const wallNow = Date.now();
      const start = this.#plan.due.find(
        ({ stamp }) =>
          wallNow >= stamp && wallNow - stamp < dispatchWindow && !this.#settled.has(occurrenceMinute(stamp)),
      );
      if (!start || performance.now() >= this.#checkAfter) return;
      let receipt: LightingExecutionReceipt;
      const settle = () => this.#settled.set(occurrenceMinute(start.stamp), performance.now() + 120000);
      try {
        receipt = await this.#worker.dispatch(scope, current.credentials, {
          occurrenceUtc: start.occurrenceUtc,
          power: start.power,
          deviceRevision: current.device.revision,
          definitionRevision: current.plan.definitions.cursor,
        });
      } catch {
        // An exchange failure is not evidence that the hardware write did not happen.
        // Recheck authority readiness, but never blindly repeat this minute locally.
        settle();
        this.#lastResult = null;
        this.#state = 'uncertain';
        this.#checkAfter = 0;
        return;
      }
      const { outcome, occurrenceUtc } = receipt;
      if ((outcome === 'verified' || outcome === 'uncertain') && occurrenceUtc) {
        settle();
        this.#lastResult = receipt;
      }
      if (outcome === 'uncertain') {
        this.#state = 'uncertain';
        this.#checkAfter = 0;
      }
    } catch {
      this.#state = 'deviceUnavailable';
      this.#checkAfter = 0;
    }
  }
}
