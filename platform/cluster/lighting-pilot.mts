import { promises as fs } from 'node:fs';
import { optional, write } from '../paths.mjs';
import type { ShadowAgent } from './agent.mts';
import { ControlPlane, isUuid, projectOrigin } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { observationAddress } from './device-observation.mts';
import { openLightingWorker } from './lighting-wire.mts';
import type { LightingExecutionReceipt } from './lighting-wire.mts';
import { schedulePreview } from './schedule-preview.mts';

type Scope = { format: 1; origin: string; home: string; node: string; deviceId: string;
  vendorRef: string; revision: number; address: string };
type Start = { stamp: number; occurrenceUtc: string; power: boolean };
type Plan = { key: string; through: number; due: Start[]; settled: Set<number> };
type Runtime = { buildId: string; executable: () => Promise<string> };
type Outcome = 'disabled' | 'configurationError' | 'waitingForSync' | 'waitingForApproval' |
  'checkingDevice' | 'deviceUnavailable' | 'maintenance' | 'ready' | 'uncertain';
const hardware = { open: openLightingWorker, preview: schedulePreview };

function pilotScope(value: unknown): Scope {
  const row = document(value, ['format', 'origin', 'home', 'node', 'deviceId', 'vendorRef', 'revision', 'address']);
  if (row.format !== 1 || !isUuid(row.home) || !isUuid(row.node) || !isUuid(row.deviceId) ||
      typeof row.vendorRef !== 'string' || !/^0x[a-f0-9]{1,32}$/.test(row.vendorRef) ||
      typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      typeof row.address !== 'string') throw new Error('Invalid local Lighting pilot configuration');
  const origin = projectOrigin(row.origin);
  if (!origin.startsWith('https://')) throw new Error('Lighting pilot requires an HTTPS coordinator');
  return { format: 1, origin, home: row.home, node: row.node, deviceId: row.deviceId,
    vendorRef: row.vendorRef, revision: row.revision, address: observationAddress(row.address) };
}

export function lightingStarts(operations: unknown[], target: string) {
  return operations.flatMap((value): Start[] => {
    const row = document(value, ['deviceId', 'occurrenceUtc', 'action', 'dispatchDeadlineUtc', 'startGraceSeconds', 'members']);
    if (row.deviceId !== target || typeof row.occurrenceUtc !== 'string' ||
        !row.action || typeof row.action !== 'object' || Array.isArray(row.action) ||
        Object.keys(row.action).length !== 1 || !('main_power' in row.action) || typeof row.action.main_power !== 'boolean') return [];
    const stamp = Date.parse(row.occurrenceUtc);
    return Number.isFinite(stamp) ? [{ stamp, occurrenceUtc: row.occurrenceUtc, power: row.action.main_power }] : [];
  }).sort((left, right) => left.stamp - right.stamp);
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

  constructor(file: string, agent: Pick<ShadowAgent, 'lightingContext'>, runtime: () => Promise<Runtime | null>, tools = hardware) {
    this.#file = file;
    this.#agent = agent;
    this.#runtime = runtime;
    this.#hardware = tools;
  }

  get configured() { return this.#scope !== null; }

  #context(scope: Scope) {
    const context = this.#agent.lightingContext(scope.deviceId);
    if (!context || context.device.vendorRef !== scope.vendorRef || context.device.revision < scope.revision ||
        context.credentials.origin !== scope.origin || context.credentials.home !== scope.home ||
        context.credentials.node !== scope.node) return null;
    return context;
  }

  status(maintenance = false) {
    const scope = this.#scope;
    const context = scope && this.#context(scope);
    const state = scope && maintenance ? 'maintenance' : scope && !context ? 'waitingForSync' : this.#state;
    return { state, deviceId: scope?.deviceId ?? null,
      lastResult: this.#lastResult,
      writeReady: Boolean(scope && this.#plan && state === 'ready' && this.#worker?.active &&
        context && context.device.revision === this.#checkedRevision && performance.now() <= this.#checkAfter) };
  }

  async load() {
    try {
      const saved = await optional(this.#file, null);
      if (saved !== null) {
        this.#scope = pilotScope(saved);
        this.#state = 'waitingForSync';
      }
    } catch { this.#state = 'configurationError'; }
  }

  async enable(deviceId: string, address: string) {
    if (this.#scope || this.#closing) throw new Error('Disable the current Lighting pilot first');
    const runtime = await this.#runtime();
    if (!runtime) throw new Error('Lighting recovery must finish before enabling the pilot');
    const context = this.#agent.lightingContext(deviceId);
    if (!context) throw new Error('Synchronize an approved installation before enabling the Lighting pilot');
    const { origin, home, node } = context.credentials;
    const scope = pilotScope({ format: 1, origin, home, node, deviceId, address,
      vendorRef: context.device.vendorRef, revision: context.device.revision });
    const api = new ControlPlane(context.credentials);
    let readiness = await api.lightingPowerReadiness(node, deviceId, scope.revision);
    if (readiness === 'unapproved') throw new Error('Owner approval is required for this device and revision');
    const worker = await this.#hardware.open(await runtime.executable(), this.#workerSignal.signal);
    try {
      await worker.inspect(scope);
      if (this.#context(scope)?.device.revision !== scope.revision) throw new Error('Lighting catalog changed during readiness checks');
      if (readiness === 'ready') readiness = await api.lightingPowerReadiness(node, deviceId, scope.revision, true);
      if (readiness === 'unapproved' || this.#context(scope)?.device.revision !== scope.revision) {
        throw new Error('Lighting approval changed during preflight');
      }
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

  async disable() {
    await fs.rm(this.#file, { force: true });
    this.#scope = null;
    this.#state = 'disabled';
    this.#lastResult = null;
    await this.#releaseWorker();
  }

  async close() {
    this.#closing = true;
    this.#workerSignal.abort();
    await this.#releaseWorker();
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
    return this.#worker.inspect({ ...scope, address });
  }

  async tick() {
    const scope = this.#scope;
    if (!scope || this.#closing) return;
    const runtime = await this.#runtime().catch(() => null);
    if (!runtime) {
      this.#state = 'maintenance';
      await this.#releaseWorker();
      return;
    }
    if (this.#worker && this.#workerBuild !== runtime.buildId) await this.#releaseWorker();
    const context = this.#context(scope);
    if (!context) {
      this.#state = 'waitingForSync';
      this.#checkAfter = 0;
      return;
    }
    const now = Date.now();
    const mono = performance.now();
    const offset = now - mono;
    if (this.#clockOffset !== null && Math.abs(offset - this.#clockOffset) >= 1000) this.#plan = null;
    this.#clockOffset = offset;
    try {
      const revision = context.device.revision;
      if (mono >= this.#checkAfter || !this.#worker?.active || this.#checkedRevision !== revision) {
        this.#state = 'waitingForApproval';
        this.#checkAfter = 0;
        const api = new ControlPlane(context.credentials);
        const readiness = await api.lightingPowerReadiness(scope.node, scope.deviceId, revision);
        if (this.#context(scope)?.device.revision !== revision || readiness === 'unapproved') return;
        if (readiness === 'uncertain') {
          this.#state = 'uncertain';
          return;
        }
        this.#state = 'checkingDevice';
        this.#worker = this.#worker?.active ? this.#worker :
          await this.#hardware.open(await runtime.executable(), this.#workerSignal.signal);
        this.#workerBuild = runtime.buildId;
        await this.#worker.inspect(scope);
        if (this.#context(scope)?.device.revision !== revision) return;
        const observed = await api.lightingPowerReadiness(scope.node, scope.deviceId, revision, true);
        if (observed !== 'ready') {
          this.#state = observed === 'uncertain' ? 'uncertain' : 'waitingForApproval';
          return;
        }
        this.#checkedRevision = revision;
        this.#checkAfter = performance.now() + 15000;
      }
      this.#state = 'ready';
      const key = context.plan.catalog.cursor + '/' + context.plan.definitions.cursor;
      if (this.#plan?.key !== key || now >= this.#plan.through - 5000) {
        const through = now + 300000;
        const plan = await this.#hardware.preview(await runtime.executable(), {
          ...context.plan, afterUtc: new Date(now - 12001).toISOString(), throughUtc: new Date(through).toISOString(),
        });
        const settled = this.#plan?.key === key ? [...this.#plan.settled].filter(start => now - start <= 12000) : [];
        this.#plan = { key, through, due: lightingStarts(plan.operations, scope.deviceId), settled: new Set(settled) };
      }
      const current = this.#context(scope);
      if (!current || current.plan.catalog.cursor !== context.plan.catalog.cursor ||
          current.plan.definitions.cursor !== context.plan.definitions.cursor ||
          current.device.revision !== this.#checkedRevision || this.#closing) return;
      const wallNow = Date.now();
      const settled = this.#plan.settled;
      const start = this.#plan.due.find(({ stamp }) => wallNow >= stamp && wallNow - stamp < 12000 && !settled.has(stamp));
      if (!start || performance.now() >= this.#checkAfter) return;
      const receipt = await this.#worker.dispatch(scope, current.credentials, {
        occurrenceUtc: start.occurrenceUtc, power: start.power,
        deviceRevision: current.device.revision, definitionRevision: current.plan.definitions.cursor,
      });
      const { outcome, occurrenceUtc } = receipt;
      if ((outcome === 'verified' || outcome === 'uncertain') && occurrenceUtc) {
        settled.add(start.stamp);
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
