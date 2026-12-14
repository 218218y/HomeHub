import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { optional, write } from '../paths.mjs';
import { boundedJson, isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { decodeDreameRun, dreameRunFence } from './dreame-lan.mts';
import { document } from './definition-contract.mts';
import type { LanTransition } from './dreame-lan.mts';
import { dreameEnvelope, dreamePassPreset, dreameShortcut } from './dreame-sync.mts';
import type { DreameScope } from './dreame-sync.mts';

export type HistoryTransition = Omit<LanTransition, 'operation' | 'evidence'> & {
  operation: 'read' | 'prepare' | 'prepare_regular_rooms' | 'prepare_regular_plan' | 'prepare_hold' | 'confirm_hold' | 'presence' | 'unavailable' | 'claim' | 'renew' | 'begin' | 'checkpoint' |
    'observe_completion' | 'observe_late_completion' | 'witness' | 'late_witness' | 'confirm' | 'abandon' | 'release' | 'cancel' | 'stopped' | 'cleanup' | 'cleanup_done' | 'requeue_unstarted';
  executor?: string;
  event?: string;
  generation?: string;
  recovery?: Envelope;
};

type Role = 'controller' | 'executor';
type Link = { run: string; epoch: number; stage: number; permit: string };
type RegularPlan = Record<string, unknown> & { format: 1 | 3; id: string; sweepPasses: number; mopPasses: number;
  mode: 'both' | 'sweepThenMop' | 'sweep' | 'mop'; target: { scope: 'all' | 'rooms' | 'zone' } };
type ExclusionPlan = ReturnType<typeof dreameShortcut> & { format: 2; id: string };
type MapHoldPlan = { format: 4; shortcut: ExclusionPlan };
type Plan = { plan: ExclusionPlan | RegularPlan | MapHoldPlan; deviceProof: string };
type Envelope = ReturnType<typeof dreameEnvelope>;
type Snapshot = { snapshot: Record<string, unknown>; digest: string };
export type RunAccess = {
  scope: DreameScope; localDevice: string; seal(id: string, plan: Plan): Envelope; open(id: string, envelope: Envelope): Plan;
  sealRecovery(run: string, stage: number, value: Snapshot): Envelope;
  openRecovery(run: string, stage: number, envelope: Envelope): Snapshot;
  sealStageIntent(run: string, stage: number, value: unknown): Envelope;
  openStageIntent(run: string, stage: number, envelope: Envelope): unknown;
  sealStageWitness(run: string, stage: number, value: unknown): Envelope;
  openStageWitness(run: string, stage: number, envelope: Envelope): unknown;
};
type Api = Pick<ControlPlane, 'dreameActiveRun' | 'dreameHistoryRun' | 'dreameClaimManualControl' | 'dreameRunningControl' | 'dreameControlIntent' |
    'dreameStopDispatch' | 'dreameRegularRoomsAvailable' | 'dreameExtendedExecutor' | 'dreameReadyExtendedExecutor' |
    'dreameFinishManualControl' | 'dreameRecordStageIntent' | 'dreameStageObservation' | 'dreameStationProgress'> &
  Partial<Pick<ControlPlane, 'dreameMapHoldExecutor' | 'dreameAdmitManual'>>;
type Endpoint = ReturnType<typeof dreameRunEndpoint>;
type Context = { api: Api; node: string; access: RunAccess; bridge: Endpoint };
const proof = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function mapHoldPlan(input: unknown): MapHoldPlan {
  const { format, shortcut } = document(input, ['format', 'shortcut']);
  const saved = jsonObject(shortcut);
  if (format !== 4 || saved.format !== 2 || !isUuid(saved.id)) throw new Error('Invalid Dreame map hold plan');
  return { format, shortcut: { ...dreameShortcut(saved, saved.id), format: 2, id: saved.id } };
}

function plan(input: unknown): Plan {
  const value = jsonObject(input);
  const saved = jsonObject(value.plan);
  if (!proof(value.deviceProof)) throw new Error('Invalid coordinated Dreame plan');
  if (saved.format === 4) return { plan: mapHoldPlan(saved), deviceProof: value.deviceProof };
  if (!isUuid(saved.id)) throw new Error('Invalid coordinated Dreame plan');
  if (saved.format === 1 || saved.format === 3) {
    const regular = dreamePassPreset(saved, saved.id, saved.format === 3);
    if (saved.format === 1 && (regular.mode !== 'sweepThenMop' || jsonObject(regular.target).scope !== 'rooms'))
      throw new Error('Coordinated regular plans require selected rooms and sequential sweep then mop');
    return { plan: regular as RegularPlan, deviceProof: value.deviceProof };
  }
  return { plan: { ...dreameShortcut(saved, saved.id), format: 2, id: saved.id }, deviceProof: value.deviceProof };
}

function stageCount(plan: Plan['plan']) {
  if (plan.format === 4) return 1;
  if (plan.format === 2) return plan.sweepPasses == null ? 1 : 2;
  if (plan.format === 1) return 2;
  const { mode, sweepPasses, mopPasses, target } = plan;
  if (target.scope === 'all') {
    if (mode === 'sweep') return sweepPasses;
    if (mode === 'mop') return mopPasses;
    return mode === 'both' ? Math.max(sweepPasses, mopPasses) : sweepPasses + mopPasses;
  }
  return mode === 'sweepThenMop' || mode === 'both' && sweepPasses !== mopPasses ? 2 : 1;
}

export function dreameRunAccess(scope: DreameScope, localDevice: string, key: Buffer): RunAccess {
  const data = (run: string | null, stage?: number) => Buffer.from(JSON.stringify([
    stage === undefined ? 'HomeHub Dreame history plan v1' : 'HomeHub Dreame recovery v2',
    scope.origin, scope.home, scope.device, scope.floor, run, ...(stage === undefined ? [] : [stage]),
  ]));
  const keyId = createHmac('sha256', key).update(data(null)).digest('base64url');
  const stageData = (run: string, stage: number, kind: 'intent' | 'witness') =>
    Buffer.concat([data(run, stage), Buffer.from(`\0stage ${kind} v1`)]);
  function seal(aad: Buffer, value: unknown) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const clear = Buffer.from(JSON.stringify(value));
    try {
      const ciphertext = Buffer.concat([cipher.update(clear), cipher.final()]);
      return dreameEnvelope({ v: 1, keyId, nonce: nonce.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url') });
    } finally { clear.fill(0); }
  }
  function open(aad: Buffer, sealed: Envelope): unknown {
    if (sealed.keyId !== keyId) throw new Error('Dreame coordinated plan key mismatch');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'), { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
    const first = decipher.update(Buffer.from(sealed.ciphertext, 'base64url'));
    try {
      const last = decipher.final();
      const clear = Buffer.concat([first, last]);
      try { return JSON.parse(clear.toString('utf8')); }
      finally { clear.fill(0); last.fill(0); }
    } finally { first.fill(0); }
  }
  return {
    scope, localDevice,
    seal: (id, value) => seal(data(id), plan(value)),
    open: (id, sealed) => plan(open(data(id), sealed)),
    sealRecovery(id, stage, value) { return seal(data(id, stage), checkedSnapshot(value, id, stage, scope.floor)); },
    openRecovery(id, stage, sealed) {
      return checkedSnapshot(open(data(id, stage), sealed), id, stage, scope.floor);
    },
    sealStageIntent: (id, stage, value) => seal(stageData(id, stage, 'intent'), value),
    openStageIntent: (id, stage, sealed) => open(stageData(id, stage, 'intent'), sealed),
    sealStageWitness: (id, stage, value) => seal(stageData(id, stage, 'witness'), value),
    openStageWitness: (id, stage, sealed) => open(stageData(id, stage, 'witness'), sealed),
  };
}

function checkedSnapshot(value: unknown, run: string, stage: number, floor: string): Snapshot {
  const { snapshot, digest } = jsonObject(value);
  const fields = ['schema', 'link', 'floor', 'plan', 'planProof', 'topology', 'originalProof', 'added', 'restoreCustomized'];
  if (Object.hasOwn(jsonObject(snapshot), 'mapOnly')) fields.push('mapOnly');
  const record = document(snapshot, fields);
  const link = document(record.link, ['run', 'epoch', 'stage', 'permit']);
  if (record.schema !== 1 || record.floor !== floor || !proof(record.originalProof) || !proof(record.planProof) ||
      !isUuid(record.plan) || typeof record.topology !== 'string' || record.topology.length > 128 ||
      typeof record.restoreCustomized !== 'boolean' ||
      (fields.includes('mapOnly') && (record.mapOnly !== true || record.added === null || stage !== 0)) ||
      (record.added !== null && (!Array.isArray(record.added) || record.added.length !== 4 ||
        !record.added.every(Number.isSafeInteger))) ||
      link.run !== run || !Number.isSafeInteger(link.epoch) || link.stage !== stage || !isUuid(link.permit) || !proof(digest))
    throw new Error('Dreame recovery snapshot scope changed');
  return { snapshot: record, digest };
}

function decode(input: unknown) {
  if (input === null) return null;
  const { preferred, dispatcher, pendingHistory, lastHistory, candidate, serverNow, generation, recovery, observedEnd,
    cleanupPermit, cleanupUntil, controlPaused, boundarySuccessor, backupStopVerified,
    controlIntentProtocol, controlIntent: intent, stageIntentProtocol, stageIntentDigest, stageIntentAt, stageIntent,
    stageObservationProtocol, stageWitness, stopUnconfirmed,
    stationProgressProtocol, stationCleaningEnd, stationVerified, mapHoldProtocol, mapHold, mapHeld, nativeHoldControl, ...legacy } = jsonObject(input);
  const run = decodeDreameRun(legacy)!;
  if (!isUuid(preferred) || (dispatcher !== null && !isUuid(dispatcher)) ||
      (pendingHistory !== null && !proof(pendingHistory)) || (lastHistory !== null && !proof(lastHistory)) ||
      (run.stage === 0) !== (lastHistory === null) || (candidate !== null && !isUuid(candidate)) ||
      (generation !== null && !isUuid(generation)) || (observedEnd !== null && !proof(observedEnd)) ||
      (cleanupPermit !== null && !isUuid(cleanupPermit)) || (cleanupUntil !== null &&
        (typeof cleanupUntil !== 'string' || !Number.isFinite(Date.parse(cleanupUntil)))) ||
      (controlPaused !== undefined && typeof controlPaused !== 'boolean') ||
      (boundarySuccessor != null && !isUuid(boundarySuccessor)) ||
      typeof serverNow !== 'string' || !Number.isFinite(Date.parse(serverNow))) throw new Error('Invalid Dreame history ledger');
  const controlIntent = intent == null ? null : jsonObject(intent);
  if (controlIntent && (!Number.isSafeInteger(controlIntent.revision) || Number(controlIntent.revision) < 1 ||
      !['pause', 'resume'].includes(String(controlIntent.action)) ||
      !['pending', 'applying', 'verified', 'unknown', 'cancelled'].includes(String(controlIntent.status))))
    throw new Error('Invalid Dreame control intent');
  if (stageIntent != null && (!proof(stageIntentDigest) ||
      typeof stageIntentAt !== 'string' || !Number.isFinite(Date.parse(stageIntentAt)))) throw new Error('Invalid Dreame stage intent');
  if (stationCleaningEnd != null && !proof(stationCleaningEnd)) throw new Error('Invalid Dreame station evidence');
  return { ...run, preferred, dispatcher, pendingHistory, lastHistory, candidate, generation, observedEnd, serverNow, backupStopVerified: backupStopVerified === true,
    controlIntentProtocol: controlIntentProtocol === 1, controlIntent,
    stageIntentProtocol: stageIntentProtocol === 1, stageIntentDigest: proof(stageIntentDigest) ? stageIntentDigest : null,
    stageIntent: stageIntent == null ? null : dreameEnvelope(stageIntent),
    stageIntentAt: typeof stageIntentAt === 'string' ? stageIntentAt : null,
    stageObservationProtocol: stageObservationProtocol === 1,
    stationProgressProtocol: stationProgressProtocol === 1, stationCleaningEnd: stationCleaningEnd ?? null,
    stationVerified: stationVerified === true,
    mapHoldProtocol: mapHoldProtocol === 1, mapHold: mapHold === true, mapHeld: mapHeld === true,
    nativeHoldControl: nativeHoldControl === true,
    stopUnconfirmed: stopUnconfirmed === true,
    stageWitness: stageWitness == null ? null : dreameEnvelope(stageWitness),
    cleanupPermit, cleanupUntil, controlPaused: controlPaused === true, boundarySuccessor: boundarySuccessor ?? null,
    recovery: recovery === null ? null : dreameEnvelope(recovery), checkpoint: dreameEnvelope(legacy.checkpoint) };
}
type Run = NonNullable<ReturnType<typeof decode>>;

export function dreameRunEndpoint(port: number, token: string, generation: string, device: string, floor: string) {
  const call = async (path: string, payload?: unknown, timeout = 5000) => {
    const reply = await fetch(`http://127.0.0.1:${port}/internal/dreame/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'x-homehub-replica': token, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (reply.status === 204) return null;
    if (reply.ok) return boundedJson(reply, 65536);
    await reply.body?.cancel();
    throw Object.assign(new Error(`Dreame coordinator endpoint returned ${reply.status}`), { status: reply.status });
  };
  return {
    generation,
    arm: () => call(`run-arm/${device}`, {}),
    disarm: () => call(`run-disarm/${device}`, {}),
    plans: () => call(`replica/${device}/${floor}`),
    regularPlans: () => call(`pass-presets/${device}/${floor}`),
    identity: async (run: string) => jsonObject(await call(`run-identity/${device}/${run}`)).deviceProof,
    stage: (link: Link, value: Plan['plan']) => call(`run-stage/${device}/${floor}`, { link, plan: value }),
    commit: (link: Link, value: Plan['plan'], snapshotProof: string, sharedIntent = false) =>
      call(`run-commit/${device}/${floor}`, { link, plan: value, snapshotProof, ...(sharedIntent ? { sharedIntent } : {}) }),
    readiness: () => call(`run-readiness/${device}/${floor}`),
    async project(run: Run | null, regularPlansAvailable: boolean, regularPlansReady: boolean, mapHoldReady = false) {
      const base = run && !['complete', 'cancelled'].includes(run.state)
        ? { id: run.runId, state: run.state, stage: run.stage, total: run.total, controlPaused: run.controlPaused,
          ...(run.backupStopVerified ? { stopVerified: true } : {}) } : null;
      const control = base && run?.controlIntentProtocol ?
        { ...base, durableControl: true, ...(run.controlIntent ? { controlIntent: run.controlIntent } : {}),
          ...(run.stopUnconfirmed ? { stopUnconfirmed: true } : {}) } : base;
      const startUnconfirmed = run?.state === 'review' && run.stageIntent && !run.stageWitness && !run.observedEnd && !run.pendingHistory;
      const stationPending = run?.stationCleaningEnd && !run.stationVerified;
      const active = control && (startUnconfirmed || stationPending) ? { ...control,
        ...(startUnconfirmed ? { startUnconfirmed: true } : {}), ...(stationPending ? { stationPending: true } : {}),
      } : control;
      if (active && run?.mapHold) {
        const mapHold = run.state === 'cancel_review' ? 'removing' : run.mapHeld ? 'held' :
          run.state === 'review' ? 'review' : 'applying';
        return call(`run-projection/${device}`, { run: { ...active, mapHold,
          ...(run.nativeHoldControl ? { nativeHoldControl: true, mapHeld: run.mapHeld } : {}) },
          regularPlansAvailable, regularPlansReady, mapHoldReady }, 1500);
      }
      if (mapHoldReady) {
        try {
          return await call(`run-projection/${device}`, { run: active, regularPlansAvailable, regularPlansReady, mapHoldReady }, 1500);
        } catch (error) {
          if (!error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
      const project = (view: typeof active) =>
        call(`run-projection/${device}`, { run: view, regularPlansAvailable, regularPlansReady }, 1500);
      const views = new Set([active, control, base]);
      for (const view of views) {
        try { return await project(view); }
        catch (error) {
          if (view === base || !error || typeof error !== 'object' || !('status' in error) || error.status !== 422) throw error;
        }
      }
    },
    projectUnknown: () => call(`run-projection/${device}`, { unavailable: true }, 1500),
    pendingManual: () => call(`run-manual/${device}`),
    waitManual: () => call(`run-manual-wait/${device}`, undefined, 2800),
    completedManual: () => call(`run-manual-completion/${device}`),
    acknowledgeManual: (request: string) => call(`run-manual-completion/${device}`, { request }),
    decideManual: (request: string, expires: number | null, outcome: string | null = null,
      details?: { reason?: string; hold?: { snapshot: Record<string, unknown>; deviceProof: string } }) =>
      call(`run-manual/${device}`, { request, expires, outcome, ...details }),
    remoteControl: (input: { request: string; action: string; run: string; epoch: number; stage: number; expires: number; readOnly?: boolean }) =>
      call(`run-control/${device}/${floor}`, input, 23000),
    classify: (snapshot: Snapshot['snapshot']) => call(`run-classify/${device}/${floor}`, snapshot, 13000),
    cleanup: (snapshot: Snapshot['snapshot'], permit: string, expires: number) =>
      call(`run-cleanup/${device}/${floor}`, { snapshot, permit, expires }, 35000),
    reconcileClosed: (run: Run, deviceProof: string) => call(`run-reconcile-closed/${device}/${floor}`, {
      run: run.runId, epoch: run.epoch, stage: run.stage, state: run.state, deviceProof,
    }, 26000),
    grant: (link: Link | null, expires = 0, intentProof?: string) =>
      call(`run-lease/${device}`, link && { link, expires, ...(intentProof ? { intentProof } : {}) }),
    receipt: () => call(`run-stage/${device}/${floor}`),
    verify: async (run: string, hash: string) => jsonObject(await call(`run-proof/${device}/${run}/${hash}`, undefined, 13000)).verified === true,
    observeStage: (snapshot: Snapshot, selected: Plan, intent: Record<string, unknown>, witness: Record<string, unknown>) =>
      call(`run-observe-stage/${device}/${floor}`, { snapshot: snapshot.snapshot, snapshotProof: snapshot.digest,
        ...selected, intent, witness }, 29000),
    backupStop: (snapshot: Snapshot['snapshot'], selected: Plan, generation: string, authority: { permit: string; expires: number } | null) =>
      call(`run-backup-stop/${device}/${floor}`, { snapshot, ...selected, generation, authority }, 28000),
  };
}

export class DreameHistoryWorker {
  #role: Role | null = null;
  #run: Run | null = null;
  #active: { link: Link; engine: string; phase: string; until: number } | null = null;
  #health: { engine: string; until: number; stageIntent: boolean; mapHold: boolean } | null = null;
  #heartbeat: Promise<void> | null = null;
  #manual: Promise<void> | null = null;
  #manualWatch: Promise<void> | null = null;
  #manualWatchRetryAt = 0;
  #manualWaiting: string | null = null;
  #admissionRetryAt = 0;
  #nativeHoldProbeAfter = 0;
  #admissionTimes: number[] = [];
  #manualCompletionRetryAt = 0;
  #remoteControl: Promise<void> | null = null;
  #controlReadback: { key: string; until: number } | null = null;
  #view: Promise<void> | null = null;
  #activeRead: Promise<Run | null> | null = null;
  #pending: Pending | null = null;
  #roleChange: { target: Role | null } | null = null;
  #last: string | null = null;
  #reviewed: string | null = null;
  #observationProbe: { key: string; until: number } | null = null;
  #stationObservation: { run: string; stage: number; permit: string; event: string; until: number } | null = null;
  #stationProtocolProbeAfter = 0;
  #closedProbeAfter = 0;
  #activeRecoveryProbeAfter = 0;
  #localRecovery: string | null = null;
  #backupProbeAfter = 0;
  #extendedProtocol: { supported: boolean; until: number; device: string } | null = null;
  #mapHoldReadiness: { device: string; until: number; executor: string | null; supported: boolean } | null = null;
  #mapHoldLookup: { device: string; result: Promise<{ executor: string | null; supported: boolean; device: string; until: number }> } | null = null;
  #work: Promise<unknown> | null = null;
  #operator: Promise<unknown> | null = null;
  #closed = false;
  #state = 'disabled';
  #file: string;

  constructor(path: string) { this.#file = path; }

  async load() {
    try {
      const role = await optional(this.#file, null);
      const change = await optional(this.#file + '.role-change', null);
      if (change !== null) {
        const { target } = jsonObject(change);
        if (target !== null && target !== 'controller' && target !== 'executor') throw new Error('Invalid Dreame role change');
        this.#roleChange = { target };
      }
      const queue = jsonObject(await optional(this.#file + '.queue', { pending: null, last: null }));
      this.#pending = queue.pending === null ? null : queued(queue.pending);
      if (queue.last !== null && !isUuid(queue.last)) throw new Error('Invalid Dreame run cursor');
      this.#last = queue.last;
      if (role === 'controller' || role === 'executor') {
        this.#role = role;
        this.#state = 'waiting';
      } else if (role !== null) this.#state = 'configurationError';
      if (this.#roleChange) this.#state = 'roleChangePending';
    } catch { this.#state = 'configurationError'; this.#role = null; this.#roleChange = null; }
  }

  status() {
    const run = this.#run;
    const times = this.#admissionTimes.toSorted((a, b) => a - b);
    return { role: this.#role, state: this.#state, pending: this.#pending?.id ?? null,
      ...(times.length ? { manualAdmission: { samples: times.length, rpcP95Ms: times[Math.ceil(times.length * 0.95) - 1] } } : {}),
      ...(this.#localRecovery ? { localRecovery: this.#localRecovery } : {}),
      run: run && { id: run.runId,
      state: run.state, stage: run.stage, total: run.total, owner: run.owner, preferred: run.preferred,
      candidate: run.candidate, controlPaused: run.controlPaused, recoveryRecorded: run.recovery !== null,
      backupStopVerified: run.backupStopVerified,
      ...(run.mapHold ? { mapHold: true, mapHeld: run.mapHeld } : {}),
      ...(run.stopUnconfirmed ? { stopUnconfirmed: true } : {}),
      completionRecorded: run.pendingHistory !== null || run.observedEnd !== null,
      ...(run.stationCleaningEnd ? { cleaningCompleted: true, stationVerified: run.stationVerified } : {}),
      ...(run.stageWitness ? { stageWitnessRecorded: true } : {}) } };
  }

  async command(context: Context | null, action?: string, arg?: string, executor?: string, request?: string) {
    if (action === 'status' && arg === undefined && executor === undefined) return this.status();
    if (action === 'check' && arg === undefined && executor === undefined && request === undefined) return this.#check(context);
    if (!context) throw new Error('An approved Dreame connection and replica binding are required');
    if (action === 'regular-plans' && arg === undefined && executor === undefined && request === undefined) {
      const plans = await context.bridge.regularPlans();
      if (!Array.isArray(plans)) throw new Error('Dreame plan list is unavailable');
      return plans.map(jsonObject)
        .map(({ id, name, sweepPasses, mopPasses }) => ({ id, name, sweepPasses, mopPasses }));
    }
    return this.#operatorCommand(async () => {
      if (action === 'enable' && (arg === 'controller' || arg === 'executor') && executor === undefined) {
        await this.#changeRole(context, arg);
      } else if (action === 'disable' && arg === undefined && executor === undefined) {
        await this.#changeRole(context, null);
      } else if (this.#role && !this.#roleChange && (action === 'start' || action === 'start-regular') && isUuid(arg) && isUuid(executor)) {
        if (request !== undefined && !isUuid(request)) throw new Error('Invalid Dreame request ID');
        await this.#start(context, arg, executor, request, action === 'start-regular');
      } else if (this.#role && action === 'cancel' && isUuid(arg) && executor === undefined) {
        const run = await this.#rpc(context, { operation: 'read', runId: arg });
        if (!run) throw new Error('Dreame coordinated run is unavailable');
        this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'cancel' });
        this.#state = 'cancelling';
      } else throw new Error('Use status, check, enable controller|executor, disable, start SHORTCUT_UUID or start-regular PRESET_UUID with EXECUTOR_NODE_UUID [REQUEST_UUID], or cancel RUN_UUID');
      return this.status();
    });
  }

  async #check(context: Context | null) {
    if (!context) return { role: this.#role, state: 'connectionOrBindingUnavailable' };
    const device = context.access.scope.device;
    const ledger = async () => {
      const started = performance.now();
      const run = await this.#rpc(context, { operation: 'read', event: 'native-hold-v1' });
      const readMs = Math.round(performance.now() - started);
      return run ? { state: 'active', readMs, run: { id: run.runId, state: run.state, version: run.version,
        stage: run.stage, total: run.total, owner: run.owner, candidate: run.candidate, recoveryPending: run.recovery !== null } } :
        { state: 'idle', readMs };
    };
    const [cloud, engine, extended, hold] = await Promise.allSettled([ledger(), context.bridge.readiness(),
      context.api.dreameReadyExtendedExecutor(device), context.api.dreameMapHoldExecutor?.(device)]);
    const local = engine.status === 'fulfilled' ? jsonObject(engine.value) : null;
    return { role: this.#role, floor: context.access.scope.floor,
      ledger: cloud.status === 'fulfilled' ? cloud.value : { state: 'unavailable' },
      localEngine: local ? { ready: local.ready === true, reason: typeof local.reason === 'string' ? local.reason : null,
        mapHoldProtocol: local.mapHoldProtocol === 1, backupStopReady: local.backupStop === true } : { ready: false, reason: 'bridgeUnavailable' },
      executors: {
        coordinated: extended.status === 'fulfilled' ? isUuid(extended.value) ? 'ready' : 'waiting' : 'unavailable',
        mapHold: hold.status === 'fulfilled' && hold.value !== undefined ? isUuid(hold.value) ? 'ready' : 'waiting' : 'unavailable',
      },
    };
  }

  async #operatorCommand<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#operator) throw new Error('Dreame history worker is busy');
    const command = this.#operator = (async () => {
      await this.#work?.catch(() => {});
      return this.#serial(task);
    })();
    try { return await command; } finally { this.#operator = null; }
  }

  async #changeRole(context: Context, target: Role | null) {
    if (this.#pending) throw new Error('A Dreame submission still awaits confirmation');
    await this.#read(context);
    if (await context.api.dreameActiveRun(context.access.scope.device) !== null)
      throw new Error('A coordinated run is still active');
    const change = { target };
    if (!this.#roleChange || this.#roleChange.target !== target) await write(this.#file + '.role-change', change);
    this.#roleChange = change;
    this.#state = 'roleChangePending';
    const receipt = jsonObject(await (target ? context.bridge.arm() : context.bridge.disarm()));
    if (receipt.armed !== (target !== null)) throw new Error('Dreame engine did not confirm the role change');
    await write(this.#file, target);
    await write(this.#file + '.role-change', null);
    this.#role = target;
    this.#roleChange = null;
    this.#state = target ? 'waiting' : 'disabled';
  }

  async #saveQueue(pending: Pending | null, last: string | null) {
    await write(this.#file + '.queue', { pending, last });
    this.#pending = pending;
    this.#last = last;
  }

  async #start(context: Context, shortcut: string, executor: string, request: string | undefined, regular: boolean) {
    if (this.#pending) {
      if (this.#pending.mapHold || this.#pending.shortcut !== shortcut || this.#pending.executor !== executor || this.#pending.regular !== regular ||
          (request !== undefined && request !== this.#pending.id)) throw new Error('A Dreame submission still awaits confirmation');
    } else {
      const id = request ?? randomUUID();
      const existing = request ? await this.#rpc(context, { operation: 'read', runId: id }) : null;
      if (existing) {
        const original = context.access.open(id, existing.checkpoint).plan;
        if (original.format === 4 || existing.preferred !== executor || original.id !== shortcut || (original.format !== 2) !== regular)
          throw new Error('Dreame request ID was already used for another plan');
        await this.#saveQueue(null, id);
        this.#run = existing;
        this.#state = existing.state;
        return;
      }
      if (regular && !await context.api.dreameRegularRoomsAvailable(context.access.scope.device))
        throw new Error('The Dreame coordinator needs the regular room migration');
      const saved = await (regular ? context.bridge.regularPlans() : context.bridge.plans());
      if (!Array.isArray(saved)) throw new Error('Dreame plan list is unavailable');
      let chosen = saved.find(row => jsonObject(row).id === shortcut);
      if (regular) {
        const preset = dreamePassPreset(chosen, shortcut);
        if (preset.mode !== 'sweepThenMop' || jsonObject(preset.target).scope !== 'rooms') {
          if (!await context.api.dreameExtendedExecutor(context.access.scope.device))
            throw new Error('The Dreame coordinator needs an extended executor');
          chosen = { ...preset, format: 3 };
        }
      }
      const selected = plan({ plan: chosen, deviceProof: await context.bridge.identity(id) });
      await this.#queuePlan(context, id, executor, selected);
    }
    await this.#submit(context);
  }

  async #queuePlan(context: Context, id: string, executor: string, selected: Plan) {
    const payload = selected.plan;
    await this.#saveQueue({ id, shortcut: payload.format === 4 ? payload.shortcut.id : payload.id, executor, scope: context.access.scope,
      regular: payload.format === 1 || payload.format === 3, extended: payload.format === 3, mapHold: payload.format === 4,
      total: stageCount(selected.plan), checkpoint: context.access.seal(id, selected) }, id);
  }

  async #webStart(context: Context, request: string, floor: unknown, draft: unknown) {
    if (floor !== context.access.scope.floor || this.#roleChange || !this.#role) return null;
    const payload = jsonObject(draft);
    const parsed = payload.format === 4 ? mapHoldPlan(payload) : payload.format === 2 && isUuid(payload.id) ? dreameShortcut(payload, payload.id) :
      dreamePassPreset(payload, request, true);
    return this.#operatorCommand(async () => {
      const prior = await this.#rpc(context, { operation: 'read', runId: request });
      if (prior) {
        const original = context.access.open(request, prior.checkpoint).plan;
        return isDeepStrictEqual(original, parsed) ? 'submitted' : null;
      }
      if (this.#pending && this.#pending.id !== request) return null;
      if (!this.#pending) {
        const device = context.access.scope.device;
        const [executor, ready] = payload.format === 4
          ? [await context.api.dreameMapHoldExecutor?.(device), true]
          : await Promise.all([context.api.dreameExtendedExecutor(device), context.api.dreameReadyExtendedExecutor(device)]);
        if (!executor || !ready) return null;
        const active = await this.#read(context);
        if (active && !['complete', 'cancelled'].includes(active.state)) return null;
        const selected = plan({ plan: parsed, deviceProof: await context.bridge.identity(request) });
        const pending = await context.bridge.pendingManual();
        if (pending === null || jsonObject(pending).request !== request) return null;
        await this.#queuePlan(context, request, executor, selected);
      } else if (!isDeepStrictEqual(context.access.open(request, this.#pending.checkpoint).plan, parsed)) return null;
      try {
        await this.#submit(context);
        return 'submitted';
      } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && [400, 403, 409, 422].includes(Number(error.status))) {
          await this.#saveQueue(null, this.#last);
          return null;
        }
        return 'unknown';
      }
    });
  }

  async #submit(context: Context) {
    const entry = this.#pending;
    if (!entry) return;
    if (!isDeepStrictEqual(entry.scope, context.access.scope)) throw new Error('Pending Dreame run targets another binding');
    this.#state = 'submissionPending';
    // Keep the same server request ID and ciphertext after a lost response.
    // A read also resolves completed runs that no longer have the active slot.
    const prior = await this.#rpc(context, { operation: 'read', runId: entry.id });
    const operation = entry.mapHold ? 'prepare_hold' : entry.extended ? 'prepare_regular_plan' : entry.regular ? 'prepare_regular_rooms' : 'prepare';
    const result = prior ?? await this.#rpc(context, { operation, runId: entry.id,
      executor: entry.executor, total: entry.total, checkpoint: entry.checkpoint });
    if (!result || result.runId !== entry.id || result.preferred !== entry.executor ||
        result.total !== entry.total || !isDeepStrictEqual(result.checkpoint, entry.checkpoint)) {
      throw new Error('Dreame submission has not been confirmed');
    }
    await this.#saveQueue(null, entry.id);
    this.#run = result;
    this.#state = result.state === 'ready' ? 'queued' : result.state;
  }

  tick(context: Context | null) {
    if ((!this.#role && !this.#roleChange) || this.#closed) return;
    if (this.#roleChange) {
      if (!context || this.#work || this.#operator) return;
      const target = this.#roleChange.target;
      return this.#serial(() => this.#changeRole(context, target)).catch(() => { this.#state = 'roleChangePending'; });
    }
    if (!context) { this.#state = this.#pending ? 'submissionPending' : 'waiting'; this.#health = null; return; }
    if (typeof context.bridge.project === 'function' && !this.#view) {
      this.#view = this.#publishView(context).catch(() => {}).finally(() => { this.#view = null; });
    }
    this.#serviceManual(context);
    if (this.#role === 'executor' && this.#run?.state === 'dispatching' && this.#run.owner === context.node && !this.#remoteControl) {
      this.#remoteControl = this.#deliverControl(context, this.#run).catch(() => {}).finally(() => { this.#remoteControl = null; });
    }
    if (this.#role === 'executor' && !this.#heartbeat) {
      this.#heartbeat = this.#pulse(context).catch(() => { this.#health = null; })
        .finally(() => { this.#heartbeat = null; });
    }
    if (this.#work || this.#operator) return this.#heartbeat;
    return this.#serial(async () => {
      try {
        if (this.#pending) await this.#submit(context);
        if (this.#role === 'executor' && !this.#health) await this.#heartbeat;
        const run = await this.#read(context);
        if (!run || ['complete', 'cancelled'].includes(run.state)) {
          await this.#reconcileClosed(context, run);
          return;
        }
        await this.#reconcileClosed(context, run);
        if (this.#role !== 'executor') return;
        const selected = context.access.open(run.runId, run.checkpoint);
        if ((selected.plan.format === 4) !== run.mapHold) throw new Error('Dreame map hold format changed');
        if (run.mapHeld && run.state !== 'cancel_review') return;
        if (!run.mapHold && run.state === 'cancel_review' && run.recovery !== null) {
          this.#active = null;
          await this.#stopCancelledStage(context, run, selected).catch(() => {});
        }
        if (!run.mapHold && run.state === 'review' && run.recovery !== null && !run.pendingHistory && run.dispatcher === context.node) {
          const value = await context.bridge.receipt();
          if (value !== null) {
            const receipt = jsonObject(value);
            const link = jsonObject(receipt.link);
            const restored = receipt.phase === 'completed';
            const event = restored ? receipt.evidence : receipt.observedEnd;
            const engine = this.#readyEngine();
            if (run.stationProgressProtocol && proof(receipt.stationCleaningEnd) &&
                (receipt.stationVerified === true || !run.stationCleaningEnd) && !run.stationVerified &&
                link.run === run.runId && link.stage === run.stage && isUuid(link.permit) && engine &&
                await context.bridge.identity(run.runId) === selected.deviceProof &&
                await this.#recordStation(context, run, link.permit, engine,
                  receipt.stationCleaningEnd, receipt.stationVerified === true)) return;
            if ((restored || !run.observedEnd) && proof(event) && link.run === run.runId &&
                link.stage === run.stage && isUuid(link.permit) &&
                await context.bridge.identity(run.runId) === selected.deviceProof) {
              this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: restored ? 'late_witness' : 'observe_late_completion',
                permit: link.permit, event });
              return;
            }
          }
        }
        if (!run.mapHold && run.state === 'review' && run.recovery && this.#reviewed !== run.runId + ':' + run.version) {
          if (await context.bridge.identity(run.runId) === selected.deviceProof) {
            const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
            const observation = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
            if (observation === 'original' || observation === 'temporary' || observation === 'conflict') {
              this.#reviewed = run.runId + ':' + run.version;
              this.#state = 'reviewMap' + observation[0]!.toUpperCase() + observation.slice(1);
            }
          }
        }
        const engine = this.#readyEngine();
        const review = run.state === 'review' || run.state === 'cancel_review';
        const unstarted = review && run.recovery === null && run.dispatcher !== null;
        const recoverable = run.recovery !== null && (run.state === 'cancel_review' || (run.state === 'review' && run.observedEnd !== null));
        const adoptHold = run.mapHold && run.state === 'review' && run.recovery !== null;
        const expired = Date.parse(run.leaseUntil) <= Date.parse(run.serverNow);
        const canObserve = run.stageObservationProtocol && run.recovery !== null && run.stageWitness !== null &&
          run.stageIntent !== null && !run.observedEnd && !run.pendingHistory &&
          (run.state === 'review' || run.state === 'dispatching' && expired);
        if (canObserve && (!engine || !expired) && await this.#observeSuccessor(context, run, selected, engine).catch(() => false)) return;
        if (!engine || run.mapHold && !this.#health?.mapHold) return;
        if (expired) {
          if (run.candidate === context.node &&
              (!review || unstarted || run.pendingHistory !== null || recoverable || canObserve || adoptHold)) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'claim' });
          }
          this.#active = null;
          return;
        }
        if (run.owner !== context.node) return;
        if (adoptHold) {
          await this.#confirmHold(context, run, selected, engine);
          return;
        }
        if (unstarted) {
          if (await context.bridge.identity(run.runId) === selected.deviceProof)
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'requeue_unstarted' });
          return;
        }
        if (recoverable && (run.state === 'cancel_review' || !run.pendingHistory)) {
          await this.#cleanup(context, run, selected);
          return;
        }
        if (run.state === 'cancel_review') return;
        if (run.pendingHistory) {
          if (await context.bridge.identity(run.runId) === selected.deviceProof &&
              await context.bridge.verify(run.runId, run.pendingHistory)) {
            this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'confirm', event: run.pendingHistory });
            this.#active = null;
          }
          return;
        }
        if (run.state === 'dispatching') {
          await this.#observe(context, run, selected);
          return;
        }
        if (run.state !== 'ready' || run.controlPaused) return;
        if (run.stageIntentProtocol && !this.#health?.stageIntent) { this.#state = 'engineUpgradeRequired'; return; }
        if (run.lastHistory && !await context.bridge.verify(run.runId, run.lastHistory)) {
          this.#state = 'historyUnavailable';
          return;
        }
        if (await context.bridge.identity(run.runId) !== selected.deviceProof ||
            run.total !== stageCount(selected.plan)) throw new Error('Dreame run plan or physical device changed');
        if (this.#closed) return;
        if (run.boundarySuccessor) {
          this.#run = await this.#rpc(context, { ...dreameRunFence(run), operation: 'release' });
          return;
        }
        const started = performance.now();
        const next = await this.#rpc(context, { ...dreameRunFence(run), operation: 'begin' });
        if (!next?.permit || next.state !== 'dispatching' || next.runId !== run.runId || next.stage !== run.stage ||
            next.owner !== context.node || next.epoch !== run.epoch || next.version !== run.version + 1 ||
            performance.now() - started > 2000) throw new Error('Dreame stage permit was not freshly confirmed');
        this.#run = next;
        const link = { run: next.runId, epoch: next.epoch, stage: next.stage, permit: next.permit };
        this.#active = { link, engine, phase: 'awaitingSnapshot', until: performance.now() + 55000 };
        if (this.#closed) return;
        await this.#grant(context, next, link, started);
        await context.bridge.stage(link, selected.plan);
      } catch {
        this.#state = this.#pending ? 'submissionPending' : 'waiting';
      }
    });
  }

  #readyEngine() {
    return this.#health && this.#health.until > performance.now() ? this.#health.engine : null;
  }

  wakeManual(resolve: () => Context | null) {
    if (!this.#role || this.#roleChange || this.#closed || this.#manual || this.#manualWatch ||
        performance.now() < this.#manualWatchRetryAt) return;
    const context = resolve();
    if (!context?.bridge.waitManual) return;
    this.#manualWatch = context.bridge.waitManual().then(reply => {
      const current = resolve();
      if (current && jsonObject(reply).wake === true && current.bridge.generation === context.bridge.generation &&
          isDeepStrictEqual(current.access.scope, context.access.scope) && current.node === context.node) {
        this.#serviceManual(current);
      }
    }).catch(() => { this.#manualWatchRetryAt = performance.now() + 3000; })
      .finally(() => { this.#manualWatch = null; });
  }

  #serviceManual(context: Context) {
    if (!this.#role || this.#roleChange || this.#closed || this.#manual) return;
    this.#manual = this.#authorizeManual(context).catch(() => {}).finally(() => { this.#manual = null; });
  }

  async #authorizeManual(context: Context) {
    const device = context.access.scope.device;
    if (performance.now() >= this.#manualCompletionRetryAt) {
      try {
        const completed = await context.bridge.completedManual?.();
        if (completed != null && !this.#closed) {
          const { request } = jsonObject(completed);
          if (isUuid(request)) {
            await context.api.dreameFinishManualControl(device, request);
            await context.bridge.acknowledgeManual(request);
          }
        }
      } catch {
        // Older engines or schemas let their short permits expire normally.
        this.#manualCompletionRetryAt = performance.now() + 5000;
      }
    }
    const pending = await context.bridge.pendingManual();
    if (pending === null || this.#closed) { this.#manualWaiting = null; return; }
    const { request, action, floor, plan: draft, run, command, remainingMs } = jsonObject(pending);
    if (!isUuid(request)) return;
    if (action === 'submit') {
      const outcome = await this.#webStart(context, request, floor, draft).catch(() => null);
      await context.bridge.decideManual(request, null, outcome);
      return;
    }
    if (action === 'coordinatedPause' || action === 'coordinatedResume' || action === 'coordinatedStop' || action === 'removeMapHold') {
      if (!isUuid(run)) return;
      const desired = action === 'coordinatedPause' ? 'pause' : action === 'coordinatedResume' ? 'resume' :
        action === 'removeMapHold' ? 'remove_hold' : 'stop';
      const state = await context.api.dreameControlIntent(device, run, 'enqueue', request, desired);
      await context.bridge.decideManual(request, null, state === 'verified' || state === 'accepted' || state === 'runChanged' ? state : null);
      return;
    }
    if (typeof command === 'string' && context.api.dreameAdmitManual && performance.now() >= this.#admissionRetryAt) {
      if (await this.#admitNative(context, request, command, typeof remainingMs === 'number' ? remainingMs : undefined)) return;
    }
    if ((action === 'pause' || action === 'resume' || action === 'stop') && this.#manualWaiting !== request) {
      const state = await context.api.dreameRunningControl(device, 'enqueue', request, action);
      if (action === 'stop' && (state === 'queued' || state === 'claimed')) {
        await context.bridge.decideManual(request, null, 'accepted');
        return;
      }
      if (state === 'queued' || state === 'claimed') return;
      if (state !== 'idle') {
        const outcome = state === 'verified' || state === 'runChanged' ? state :
          state === 'unknown' ? (action === 'stop' ? 'stopUnconfirmed' : 'unknown') : null;
        await context.bridge.decideManual(request, null, outcome);
        return;
      }
    }
    this.#manualWaiting = request;
    let expires: number | null = null;
    const started = performance.now();
    const receipt = await context.api.dreameClaimManualControl(device, request);
    if (receipt === null && !this.#closed) {
      // A live permit is contention, not a rejection. Keep the same request
      // ID and respect its engine-side deadline. A new run must not receive
      // a control that was submitted against idle/manual work.
      if (await context.api.dreameActiveRun(device) === null) return;
    }
    if (receipt !== null && !this.#closed) {
      const row = jsonObject(receipt);
      if (row.request === request && typeof row.expiresAt === 'string' && typeof row.serverNow === 'string') {
        const remaining = Math.floor(Date.parse(row.expiresAt) - Date.parse(row.serverNow) - (performance.now() - started) - 1000);
        if (remaining >= 1500) expires = Date.now() + Math.min(18000, remaining);
      }
    }
    await context.bridge.decideManual(request, expires);
    this.#manualWaiting = null;
  }

  async #admitNative(context: Context, request: string, command: string, remainingMs?: number) {
    const device = context.access.scope.device;
    const started = performance.now();
    let granted = false;
    let admissionReceived = false;
    try {
      const row = jsonObject(await context.api.dreameAdmitManual!(device, request, command));
      admissionReceived = true;
      const elapsed = performance.now() - started;
      if (row.reason === 'admissionBusy') {
        if (remainingMs !== undefined && remainingMs - elapsed < 950)
          await context.bridge.decideManual(request, null, null, { reason: 'admissionBusy' });
        return true; // Wait within the engine's original deadline.
      }
      if (typeof row.reason === 'string' && ['activeRunConflict', 'mapRestorePending', 'mapHoldConflict', 'requestExpired'].includes(row.reason)) {
        await context.bridge.decideManual(request, null, null, { reason: row.reason });
        return true;
      }
      if (row.request !== request || typeof row.expiresAt !== 'string' || typeof row.serverNow !== 'string')
        throw new Error('Invalid Dreame dispatch authority');
      granted = true;
      const remaining = Math.floor(Date.parse(row.expiresAt) - Date.parse(row.serverNow) - elapsed - 1000);
      if (!Number.isFinite(remaining) || remaining < 1500) {
        await context.api.dreameFinishManualControl(device, request);
        await context.bridge.decideManual(request, null, null, { reason: 'requestExpired' });
        return true;
      }
      let hold: { snapshot: Record<string, unknown>; deviceProof: string } | undefined;
      if (row.hold != null) {
        const { run, recovery, checkpoint } = jsonObject(row.hold);
        if (!isUuid(run)) throw new Error('Invalid Dreame map hold');
        const plan = context.access.open(run, dreameEnvelope(checkpoint));
        const proof = context.access.openRecovery(run, 0, dreameEnvelope(recovery));
        if (plan.plan.format !== 4 || proof.snapshot.mapOnly !== true || proof.snapshot.plan !== plan.plan.shortcut.id)
          throw new Error('Dreame map hold proof changed');
        hold = { snapshot: proof.snapshot, deviceProof: plan.deviceProof };
      }
      // A lost engine reply is uncertain. Do not release the cloud permit
      // unless the engine explicitly rejected delivery.
      granted = false;
      const delivered = await context.bridge.decideManual(request, Date.now() + Math.min(18000, remaining), null,
        hold ? { hold } : undefined);
      if (delivered && jsonObject(delivered).delivered === false) await context.api.dreameFinishManualControl(device, request);
      else {
        this.#admissionTimes.push(Math.round(elapsed));
        if (this.#admissionTimes.length > 128) this.#admissionTimes.shift();
      }
    } catch (error) {
      if (!admissionReceived && typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
        this.#admissionRetryAt = performance.now() + 30_000;
        return false;
      }
      if (granted) await context.api.dreameFinishManualControl(device, request).catch(() => {});
      await context.bridge.decideManual(request, null, null, { reason: granted ? 'mapHoldConflict' : 'coordinationUnknown' }).catch(() => {});
    }
    return true;
  }

  async #deliverControl(context: Context, active: Run) {
    if (active.mapHold) return;
    const device = context.access.scope.device;
    const started = performance.now();
    const durable = active.controlIntentProtocol && active.controlIntent !== null;
    const readback = durable && active.controlIntent?.status === 'unknown';
    if (durable && !readback && active.controlIntent?.status !== 'pending') return;
    if (readback) {
      const key = `${active.runId}:${active.controlIntent!.revision}`;
      if (this.#controlReadback?.key === key && performance.now() < this.#controlReadback.until) return;
      this.#controlReadback = { key, until: performance.now() + 5000 };
    }
    const receipt = durable ? await context.api.dreameControlIntent(device, active.runId, readback ? 'readback' : 'take') :
      await context.api.dreameRunningControl(device, 'take');
    if (receipt === null || this.#closed) return;
    const { request, action, run, epoch, stage, expiresAt, serverNow } = jsonObject(receipt);
    if (!isUuid(request) || !isUuid(run) || (action !== 'pause' && action !== 'resume') || typeof epoch !== 'number' ||
        typeof stage !== 'number' || typeof expiresAt !== 'string' || typeof serverNow !== 'string') return;
    const budget = Math.floor(Date.parse(expiresAt) - Date.parse(serverNow) - (performance.now() - started) - 500);
    if (!Number.isFinite(budget) || budget < 1500) return;
    let outcome = 'unknown';
    try {
      const result = jsonObject(await context.bridge.remoteControl({ request, action, run, epoch, stage,
        expires: Date.now() + budget, ...(readback ? { readOnly: true } : {}) }));
      if (result.status === 'verified') outcome = 'verified';
    } catch {
      // A failed response cannot justify sending another pause or resume.
    }
    if (readback) {
      if (outcome === 'verified') await context.api.dreameControlIntent(device, active.runId, 'confirm_readback', request, action);
    } else if (durable) await context.api.dreameControlIntent(device, active.runId, 'finish', request, outcome);
    else await context.api.dreameRunningControl(device, 'finish', request, outcome);
  }

  async #pulse(context: Context) {
    const status = jsonObject(await context.bridge.readiness());
    const engine = status.engine;
    if (!isUuid(engine)) throw new Error('Dreame recovery bridge is unavailable');
    if (status.ready !== true) {
      this.#health = null;
      await this.#rpc(context, { operation: 'unavailable', generation: engine });
      return;
    }
    const canExecuteExtended = status.regularPlans === true && await this.#supportsExtendedPlans(context);
    const mapHold = status.mapHoldProtocol === 1 && canExecuteExtended && status.stopDispatch === 2 &&
      (await this.#mapHoldAvailability(context)).supported;
    const event = mapHold ? 'regular-plan-map-hold-v1' : canExecuteExtended ? status.stopDispatch === 2 ? 'regular-plan-stop-v2' : 'regular-plan-v1' :
      status.regularRooms === true ? 'regular-rooms-v1' : undefined;
    await this.#rpc(context, { operation: 'presence', generation: engine, ...(event ? { event } : {}) });
    this.#health = { engine, until: performance.now() + 6500, stageIntent: status.stageIntentProtocol === 1, mapHold };
    const run = this.#run;
    const active = this.#active;
    if (!run || this.#closed || run.owner !== context.node || run.generation !== engine ||
        (run.mapHold && (!mapHold || run.mapHeld && run.state !== 'cancel_review')) ||
        (run.state === 'dispatching' && (!active || active.engine !== engine || active.link.run !== run.runId ||
          active.link.epoch !== run.epoch || active.link.stage !== run.stage)) ||
        (run.state !== 'ready' && run.state !== 'dispatching' &&
            !(['review', 'cancel_review'].includes(run.state) && (run.pendingHistory || run.recovery)))) return;
    const started = performance.now();
    const renewed = await this.#rpc(context, { ...dreameRunFence(run), operation: 'renew' }).catch(() => null);
    if (!renewed || this.#closed || renewed.owner !== context.node || renewed.runId !== run.runId ||
        renewed.epoch !== run.epoch || renewed.stage !== run.stage || renewed.version !== run.version ||
        renewed.state !== run.state || this.#readyEngine() !== engine) return;
    if (active && run.state === 'dispatching' && this.#run?.version === run.version && this.#run?.state === run.state)
      await this.#grant(context, renewed, active.link, started);
  }

  async #supportsExtendedPlans(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#extendedProtocol;
    const now = performance.now();
    if (cached?.device === device && cached.until > now) return cached.supported;
    const supported = await context.api.dreameExtendedExecutor(device).then(isUuid, () => false);
    this.#extendedProtocol = { supported, device, until: now + (supported ? 300_000 : 30_000) };
    return supported;
  }

  async #mapHoldAvailability(context: Context) {
    const device = context.access.scope.device;
    const cached = this.#mapHoldReadiness;
    if (cached?.device === device && cached.until > performance.now()) return cached;
    if (this.#mapHoldLookup?.device === device) return this.#mapHoldLookup.result;
    const result = (async () => {
      const availability = await context.api.dreameMapHoldExecutor?.(device)
        .then(executor => ({ executor, supported: true, retry: 2000 }), error => ({
          executor: null, supported: cached?.device === device && cached.supported,
          retry: error && typeof error === 'object' && error.status === 404 ? 30_000 : 2500,
        }));
      return this.#mapHoldReadiness = { device, executor: availability?.executor ?? null,
        supported: availability?.supported ?? false, until: performance.now() + (availability?.retry ?? 30_000) };
    })();
    this.#mapHoldLookup = { device, result };
    try { return await result; }
    finally { if (this.#mapHoldLookup?.result === result) this.#mapHoldLookup = null; }
  }

  async #grant(context: Context, run: Run, link: Link, sent: number) {
    const remaining = Math.min(5000, Date.parse(run.leaseUntil) - Date.parse(run.serverNow) - (performance.now() - sent) - 1000);
    if (remaining < 1500 || this.#closed || run.generation !== this.#readyEngine()) throw new Error('Dreame cloud lease expired');
    await context.bridge.grant(link, Date.now() + Math.floor(remaining));
  }

  async #observe(context: Context, run: Run, selected: Plan) {
    const engine = this.#readyEngine();
    if (!engine || run.generation !== engine || run.dispatcher !== context.node) return;
    const payload = await context.bridge.receipt();
    const receipt = payload === null ? null : jsonObject(payload);
    const saved = receipt ? jsonObject(receipt.link) : null;
    const same = saved && saved.run === run.runId && saved.epoch === run.epoch && saved.stage === run.stage && isUuid(saved.permit);
    if (same && typeof receipt?.phase === 'string') {
      const phase = receipt.phase;
      if (!this.#active || this.#active.link.permit !== saved.permit || this.#active.phase !== phase) {
        const duration = phase === 'sweeping' || phase === 'mopping' ? 4 * 3600000 + 120000 : 240000;
        this.#active = { link: { run: run.runId, epoch: run.epoch, stage: run.stage, permit: saved.permit as string },
          engine, phase, until: performance.now() + duration };
      }
    }
    const active = this.#active;
    if (!active || active.engine !== engine || active.link.run !== run.runId ||
        active.link.epoch !== run.epoch || active.link.stage !== run.stage) return;
    const link = active.link;
    const move = dreameRunFence(run);
    if (same && receipt?.phase === 'checkpoint' && !this.#closed && performance.now() < active.until) {
      const snapshot = checkedSnapshot({ snapshot: receipt.snapshot, digest: receipt.snapshotProof }, run.runId, run.stage, context.access.scope.floor);
      if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame map hold checkpoint changed');
      if (!run.recovery) {
        this.#run = await this.#rpc(context, { ...move, operation: 'checkpoint', permit: link.permit,
          recovery: context.access.sealRecovery(run.runId, run.stage, snapshot) });
      } else {
        const persisted = context.access.openRecovery(run.runId, run.stage, run.recovery);
        if (!isDeepStrictEqual(persisted, snapshot)) throw new Error('Dreame recovery checkpoint changed');
        await context.bridge.commit(link, selected.plan, persisted.digest, !run.mapHold && run.stageIntentProtocol);
      }
      return;
    }
    if (same && receipt && run.mapHold) {
      if (receipt.phase === 'held' && performance.now() < active.until) {
        await this.#confirmHold(context, run, selected, engine);
        return;
      }
      if (receipt.phase === 'recovery') active.until = 0;
    } else if (same && receipt) {
      if (run.stageIntentProtocol && receipt.stageIntent != null && !this.#closed && performance.now() < active.until) {
        const stageIntent = jsonObject(receipt.stageIntent);
        const intentProof = receipt.stageIntentProof;
        const history = stageIntent.historyBefore;
        if (!proof(intentProof) || stageIntent.commandId !== link.permit || !Number.isSafeInteger(stageIntent.sentAtSecs) ||
            !Array.isArray(history) || history.length > 20 || !history.every(proof))
          throw new Error('Invalid local Dreame stage intent');
        const recovery = run.recovery && context.access.openRecovery(run.runId, run.stage, run.recovery);
        if (!recovery) throw new Error('Dreame stage intent has no recovery checkpoint');
        const intent = { format: 1, link, stageIntent, snapshotProof: recovery.digest };
        if (!run.stageIntent) {
          await context.api.dreameRecordStageIntent(context.access.scope.device, move, link.permit, engine,
            intentProof, context.access.sealStageIntent(run.runId, run.stage, intent));
        } else {
          if (run.stageIntentDigest !== intentProof ||
              !isDeepStrictEqual(context.access.openStageIntent(run.runId, run.stage, run.stageIntent), intent))
            throw new Error('Shared Dreame stage intent changed');
          const now = performance.now();
          const renewed = await this.#rpc(context, { ...move, operation: 'renew' });
          if (!renewed || renewed.state !== 'dispatching' || renewed.owner !== context.node || renewed.generation !== engine ||
              renewed.version !== run.version || renewed.stage !== run.stage || renewed.epoch !== run.epoch || this.#closed) return;
          const budget = Math.floor(Math.min(5000, Date.parse(renewed.leaseUntil) - Date.parse(renewed.serverNow) - (performance.now() - now) - 1000));
          if (budget >= 1500) await context.bridge.grant(link, Date.now() + budget, intentProof);
        }
      }
      const event = receipt.phase === 'completed' ? receipt.evidence : receipt.observedEnd;
      if ((!proof(event) || run.stationProgressProtocol && proof(receipt.stationCleaningEnd)) &&
          run.stageObservationProtocol && !run.stageWitness && run.stageIntentDigest && receipt.stageWitness != null) {
        const witness = jsonObject(receipt.stageWitness);
        if (witness.intentProof !== run.stageIntentDigest || !Number.isSafeInteger(witness.seenAtSecs) ||
            typeof witness.stationRequired !== 'boolean') throw new Error('Invalid Dreame stage witness');
        await context.api.dreameStageObservation(context.access.scope.device, move, link.permit, engine, run.stageIntentDigest,
          { witness: context.access.sealStageWitness(run.runId, run.stage, { format: 1, link, witness }),
            stationRequired: witness.stationRequired });
        if (witness.stationRequired && run.stationProgressProtocol) return;
      }
      if (await this.#recordStation(context, run, link.permit, engine,
        receipt.stationCleaningEnd, receipt.stationVerified === true)) return;
      if (proof(event) && !run.observedEnd) {
        this.#run = await this.#rpc(context, { ...move, operation: 'observe_completion', permit: link.permit, event });
        return;
      }
      if (receipt.phase === 'completed' && proof(event) && run.observedEnd === event) {
        this.#run = await this.#rpc(context, { ...move, operation: 'witness', permit: link.permit, event });
        return;
      }
      if (receipt.phase === 'recovery') active.until = 0;
    }
    if (performance.now() >= active.until) {
      await context.bridge.grant(null);
      this.#run = await this.#rpc(context, { ...move, operation: 'abandon', permit: link.permit });
      this.#active = null;
    }
  }

  async #confirmHold(context: Context, run: Run, selected: Plan, engine: string) {
    if (this.#closed || !run.recovery || await context.bridge.identity(run.runId) !== selected.deviceProof) return;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if (recovery.snapshot.mapOnly !== true) throw new Error('Missing Dreame map hold recovery proof');
    const position = jsonObject(await context.bridge.classify(recovery.snapshot)).position;
    if (position !== 'temporary') {
      this.#state = position === 'conflict' ? 'reviewMapConflict' : 'reviewMapOriginal';
      return;
    }
    const { permit } = jsonObject(recovery.snapshot.link);
    if (this.#closed || !isUuid(permit)) return;
    const held = await this.#rpc(context, { ...dreameRunFence(run), operation: 'confirm_hold', permit, generation: engine });
    if (held?.mapHeld) {
      this.#run = held;
      this.#active = null;
      await context.bridge.grant(null).catch(() => {});
    }
  }

  async #recordStation(context: Context, run: Run, permit: string, engine: string, event: unknown, verified: boolean) {
    if (!run.stationProgressProtocol || !run.stageWitness || !run.stageIntentDigest || !proof(event) ||
        this.#closed || run.owner !== context.node || run.generation !== engine || run.stationVerified ||
        (!verified && run.stationCleaningEnd === event)) return false;
    return await context.api.dreameStationProgress(context.access.scope.device, dreameRunFence(run), permit,
      engine, run.stageIntentDigest, event, verified) === true;
  }

  async #observeSuccessor(context: Context, run: Run, selected: Plan, engine: string | null) {
    if (!run.recovery || !run.stageIntent || !run.stageWitness || !run.stageIntentAt || !run.stageIntentDigest ||
        this.#closed || typeof context.bridge.observeStage !== 'function') return false;
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    const savedIntent = jsonObject(context.access.openStageIntent(run.runId, run.stage, run.stageIntent));
    const savedWitness = jsonObject(context.access.openStageWitness(run.runId, run.stage, run.stageWitness));
    const link = jsonObject(recovery.snapshot.link);
    const intent = jsonObject(savedIntent.stageIntent);
    const witness = jsonObject(savedWitness.witness);
    if (savedIntent.format !== 1 || savedWitness.format !== 1 || savedIntent.snapshotProof !== recovery.digest ||
        !isDeepStrictEqual(savedIntent.link, link) || !isDeepStrictEqual(savedWitness.link, link) ||
        !isUuid(link.permit) || intent.commandId !== link.permit || witness.intentProof !== run.stageIntentDigest ||
        !Number.isSafeInteger(intent.sentAtSecs) || !Number.isSafeInteger(witness.seenAtSecs) ||
        typeof witness.stationRequired !== 'boolean' ||
        Math.abs(Date.parse(run.stageIntentAt) - Number(intent.sentAtSecs) * 1000) > 30_000) return false;
    const cached = this.#stationObservation;
    if (cached?.run === run.runId && cached.stage === run.stage && cached.permit === link.permit &&
        cached.until > performance.now()) {
      if (run.state === 'review' && engine &&
          await this.#recordStation(context, run, link.permit, engine, cached.event, true)) return true;
      // Keep qualified evidence until the current coordinator fence is ready.
      return false;
    }
    const key = `${run.runId}:${run.version}`;
    if (this.#observationProbe?.key === key && performance.now() < this.#observationProbe.until) return false;
    this.#observationProbe = { key, until: performance.now() + 8000 };
    const response = jsonObject(await context.bridge.observeStage(recovery, selected, intent, witness));
    if (response.state === 'active') this.#state = 'observingStage';
    if (response.state === 'stationRequired') {
      this.#state = 'reviewStationRequired';
      if (!run.stationProgressProtocol || !witness.stationRequired || !proof(response.event)) return false;
      const verified = response.stationVerified === true;
      if (verified) this.#stationObservation = { run: run.runId, stage: run.stage,
        permit: link.permit, event: response.event, until: performance.now() + 30_000 };
      return run.state === 'review' && !!engine &&
        await this.#recordStation(context, run, link.permit, engine, response.event, verified);
    }
    if (response.state !== 'completed' || !proof(response.event) || witness.stationRequired || this.#closed ||
        run.state !== 'review' || !engine || run.owner !== context.node || run.generation !== engine) return false;
    return await context.api.dreameStageObservation(context.access.scope.device, dreameRunFence(run), link.permit,
      engine, run.stageIntentDigest, { endEvent: response.event }) === true;
  }

  async #cleanup(context: Context, run: Run, selected: Plan) {
    if (!run.recovery || this.#closed || await context.bridge.identity(run.runId) !== selected.deviceProof) return;
    const event = run.state === 'cancel_review' ? undefined : run.observedEnd ?? undefined;
    if (run.state !== 'cancel_review' && (!event || !await context.bridge.verify(run.runId, event))) return;
    const snapshot = context.access.openRecovery(run.runId, run.stage, run.recovery);
    if ((snapshot.snapshot.mapOnly === true) !== run.mapHold) throw new Error('Dreame cleanup snapshot changed');
    const move = dreameRunFence(run);
    const output = event ? { event } : {};
    const started = performance.now();
    const permitted = await this.#rpc(context, { ...move, ...output, operation: 'cleanup' }).catch(error => {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 400) return null;
      throw error;
    });
    if (!permitted?.cleanupPermit || !permitted.cleanupUntil || permitted.runId !== run.runId ||
        permitted.epoch !== run.epoch || permitted.version !== run.version || permitted.stage !== run.stage ||
        permitted.owner !== context.node || this.#closed) return;
    const budget = Math.floor(Date.parse(permitted.cleanupUntil) - Date.parse(permitted.serverNow) -
      (performance.now() - started) - 500);
    if (budget < 1500 || budget > 9000) return;
    const result = jsonObject(await context.bridge.cleanup(snapshot.snapshot, permitted.cleanupPermit, Date.now() + budget));
    if (result.state !== 'restored') {
      const reason = new Map([
        ['settingsPending', 'customizationRecoveryPending'], ['conflict', 'reviewMapConflict'],
        ['permitExpired', 'cleanupPermitExpired'], ['idleUnconfirmed', 'cleanupIdleUnconfirmed'],
        ['mapReadPending', 'cleanupMapReadPending'], ['writeUnconfirmed', 'cleanupWriteUnconfirmed'],
      ]);
      this.#state = typeof result.state === 'string' ? reason.get(result.state) ?? 'cleanupPending' : 'cleanupPending';
      return;
    }
    this.#run = await this.#rpc(context, { ...move, ...output, operation: 'cleanup_done', permit: permitted.cleanupPermit });
  }

  async #stopCancelledStage(context: Context, run: Run, selected: Plan) {
    if (!run.recovery || run.backupStopVerified || this.#closed || performance.now() < this.#backupProbeAfter) return;
    this.#backupProbeAfter = performance.now() + 2500;
    const status = jsonObject(await context.bridge.readiness());
    if (status.stopDispatch !== 2 || !isUuid(status.engine)) return;
    const generation = status.engine;
    const device = context.access.scope.device;
    const fence = dreameRunFence(run);
    const recovery = context.access.openRecovery(run.runId, run.stage, run.recovery);
    const observed = jsonObject(await context.bridge.backupStop(recovery.snapshot, selected, generation, null));
    if (this.#closed) return;
    if (observed.state === 'idle') {
      await context.api.dreameStopDispatch(device, fence, generation, 'observe_idle');
      return;
    }
    if (observed.state !== 'eligible') return;
    const reservation = await context.api.dreameStopDispatch(device, fence, generation, 'reserve');
    if (reservation === null || this.#closed) return;
    const { permit, stage } = jsonObject(reservation);
    if (!isUuid(permit) || stage !== run.stage) return;
    const started = performance.now();
    const raw = await context.api.dreameStopDispatch(device, fence, generation, 'commit', permit).catch(() => {
      // Only recover a database acknowledgement here. The physical bridge
      // must never be retried on an uncertain response below.
      if (this.#closed) return null;
      return context.api.dreameStopDispatch(device, fence, generation, 'commit_status', permit).catch(() => null);
    });
    if (raw === null) return;
    const { permit: committed, stage: committedStage, expiresAt, serverNow } = jsonObject(raw);
    if (committed !== permit || committedStage !== stage || typeof expiresAt !== 'string' || typeof serverNow !== 'string') return;
    const budget = Math.floor(Date.parse(expiresAt) - Date.parse(serverNow) - (performance.now() - started) - 1000);
    if (budget < 1500 || budget > 24000 || !Number.isFinite(budget) || this.#closed) return;
    const result = jsonObject(await context.bridge.backupStop(recovery.snapshot, selected, generation, { permit, expires: Date.now() + budget }));
    if (result.state === 'verified' || result.state === 'idle')
      await context.api.dreameStopDispatch(device, fence, generation, 'finish', permit);
    else if (result.state === 'targetUnconfirmed')
      await context.api.dreameStopDispatch(device, fence, generation, 'release_unsent', permit);
  }

  async #readView(context: Context, runId?: string) {
    const target = runId ? { runId } : {};
    if ((await this.#mapHoldAvailability(context)).supported) {
      if (performance.now() >= this.#nativeHoldProbeAfter) {
        const native = await this.#rpc(context, { operation: 'read', ...target, event: 'native-hold-v1' });
        if (!native || native.nativeHoldControl) return native;
        this.#nativeHoldProbeAfter = performance.now() + 30_000;
      }
      const hold = await this.#rpc(context, { operation: 'read', ...target, event: 'map-hold-v1' });
      if (!hold || hold.mapHoldProtocol) return hold;
    }
    if (performance.now() >= this.#stationProtocolProbeAfter) {
      const station = await this.#rpc(context, { operation: 'read', ...target, event: 'station-progress-v1' });
      if (!station || station.stationProgressProtocol) return station;
      this.#stationProtocolProbeAfter = performance.now() + 30_000;
    }
    const result = await this.#rpc(context, { operation: 'read', ...target, event: 'control-intent-v1' });
    return result && !result.controlIntentProtocol ?
      this.#rpc(context, { operation: 'read', ...target, event: 'control-state-v1' }) : result;
  }

  #readActive(context: Context) {
    return this.#activeRead ??= this.#readView(context).finally(() => { this.#activeRead = null; });
  }

  async #publishView(context: Context) {
    const run = await this.#readActive(context).catch(async error => {
      if (!this.#closed && !this.#roleChange) await context.bridge.projectUnknown?.().catch(() => {});
      throw error;
    });
    const regularPlansAvailable = await this.#supportsExtendedPlans(context);
    const ready = regularPlansAvailable &&
      await context.api.dreameReadyExtendedExecutor(context.access.scope.device).then(isUuid, () => false);
    const hold = await this.#mapHoldAvailability(context);
    if (!this.#closed && !this.#roleChange) await context.bridge.project(run, regularPlansAvailable, ready, hold.executor !== null);
  }

  async #read(context: Context) {
    const found = await this.#readActive(context);
    const previous = this.#run?.runId ?? this.#last;
    this.#run = found ?? (previous ? await this.#readView(context, previous) : null);
    if (found && !this.#pending && this.#last !== found.runId) await this.#saveQueue(null, found.runId);
    const sameReview = this.#run?.runId === previous && this.#run?.state === 'review';
    if (!sameReview || !/^(reviewMap|reviewStation|cleanup|customizationRecovery|observingStage)/.test(this.#state)) {
      this.#state = this.#run?.state === 'ready' && this.#run.controlPaused ? 'pausedBetweenStages' : this.#run?.state ?? 'ready';
    }
    return this.#run;
  }

  async #reconcileClosed(context: Context, latest: Run | null) {
    const active = latest !== null && !['complete', 'cancelled'].includes(latest.state);
    if (!context.bridge.reconcileClosed || this.#closed ||
        performance.now() < (active ? this.#activeRecoveryProbeAfter : this.#closedProbeAfter)) return;
    if (active) this.#activeRecoveryProbeAfter = performance.now() + 10_000;
    else this.#closedProbeAfter = performance.now() + 10_000;
    try {
      const value = await context.bridge.receipt();
      if (value === null) { this.#localRecovery = null; return; }
      const receipt = jsonObject(value);
      if (['completed', 'cancelled', 'restored', 'reconciled'].includes(String(receipt.phase))) { this.#localRecovery = null; return; }
      const { run: id, stage, epoch, permit } = jsonObject(receipt.link);
      if (!isUuid(id) || !isUuid(permit) || typeof stage !== 'number' || typeof epoch !== 'number') return;
      const run = latest?.runId === id ? latest : await this.#rpc(context, { operation: 'read', runId: id });
      if (!run || run.runId !== id || run.epoch < epoch || run.stage < stage ||
          (run.state !== 'cancelled' && !(run.state === 'complete' && run.stage > stage))) return;
      if (active) { this.#localRecovery = 'waitingForActiveRun'; return; }
      const selected = context.access.open(run.runId, run.checkpoint);
      const state = jsonObject(await context.bridge.reconcileClosed(run, selected.deviceProof)).state;
      this.#localRecovery = typeof state === 'string' && state !== 'clear' ? state : null;
      if (state === 'mapConflict' || state === 'settingsConflict')
        this.#state = state === 'mapConflict' ? 'reviewMapConflict' : 'customizationRecoveryPending';
    } catch {
      // A disconnected engine or older build retains its recovery record.
    }
  }

  #rpc(context: Context, transition: HistoryTransition) {
    const generation = this.#readyEngine();
    return context.api.dreameHistoryRun(context.access.scope.device, {
      ...(generation ? { generation } : {}), ...transition,
    }).then(decode);
  }

  async #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#work) throw new Error('Dreame history worker is busy');
    const work = this.#work = task();
    try { return await work; } finally { this.#work = null; }
  }

  async close() { this.#closed = true; await Promise.allSettled([this.#work, this.#heartbeat, this.#operator, this.#manual, this.#manualWatch, this.#remoteControl, this.#view]); }
}

type Pending = { id: string; shortcut: string; executor: string; scope: DreameScope; total: number; checkpoint: Envelope; regular: boolean; extended: boolean; mapHold: boolean };

function queued(value: unknown): Pending {
  const { id, shortcut, executor, scope, total, checkpoint, regular, extended, mapHold } = jsonObject(value);
  if (!isUuid(id) || !isUuid(shortcut) || !isUuid(executor) || typeof total !== 'number' || !Number.isInteger(total) ||
      total < 1 || total > (extended === true ? 6 : 2) || (regular === true && extended !== true && total !== 2) ||
      (regular !== undefined && typeof regular !== 'boolean') || (extended !== undefined && typeof extended !== 'boolean') ||
      (extended === true && regular !== true) || (mapHold !== undefined && typeof mapHold !== 'boolean') ||
      (mapHold === true && (regular === true || total !== 1)))
    throw new Error('Invalid pending Dreame submission');
  const binding = jsonObject(scope);
  if (!isUuid(binding.home) || !isUuid(binding.device) || typeof binding.origin !== 'string' || typeof binding.floor !== 'string')
    throw new Error('Invalid pending Dreame scope');
  return { id, shortcut, executor, total, regular: regular === true, extended: extended === true, mapHold: mapHold === true, checkpoint: dreameEnvelope(checkpoint),
    scope: { origin: binding.origin, home: binding.home, device: binding.device, floor: binding.floor } };
}
