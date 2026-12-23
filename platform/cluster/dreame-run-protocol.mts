// Wire and at-rest shapes of a coordinated L20 run: ledger rows, plans, sealed
// recovery evidence and the durable submission entry. Everything here is pure.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { isUuid, jsonObject } from './control-plane.mts';
import type { ControlPlane } from './control-plane.mts';
import { document } from './definition-contract.mts';
import { decodeDreameRun } from './dreame-lan.mts';
import type { LanTransition } from './dreame-lan.mts';
import type { dreameRunEndpoint } from './dreame-run-endpoint.mts';
import { dreameEnvelope, dreamePassPreset, dreameShortcut } from './dreame-sync.mts';
import type { DreameScope } from './dreame-sync.mts';

export type HistoryTransition = Omit<LanTransition, 'operation' | 'evidence'> & {
  operation:
    | 'read'
    | 'prepare'
    | 'prepare_regular_rooms'
    | 'prepare_regular_plan'
    | 'prepare_regular_area'
    | 'area_capability'
    | 'prepare_hold'
    | 'prepare_shortcut_hold'
    | 'shortcut_capability'
    | 'confirm_hold'
    | 'presence'
    | 'unavailable'
    | 'claim'
    | 'renew'
    | 'begin'
    | 'checkpoint'
    | 'observe_completion'
    | 'observe_late_completion'
    | 'witness'
    | 'late_witness'
    | 'confirm'
    | 'abandon'
    | 'release'
    | 'cancel'
    | 'expire_shortcut_hold'
    | 'shortcut_not_dispatched'
    | 'shortcut_stop_verified'
    | 'stopped'
    | 'cleanup'
    | 'cleanup_done'
    | 'requeue_unstarted';
  executor?: string;
  event?: string;
  generation?: string;
  recovery?: Envelope;
  mapSignature?: string;
};

export type Role = 'controller' | 'executor';
export type Link = { run: string; epoch: number; stage: number; permit: string };
type RegularPlan = Record<string, unknown> & {
  format: 1 | 3;
  id: string;
  sweepPasses: number;
  mopPasses: number;
  mode: 'both' | 'sweepThenMop' | 'sweep' | 'mop';
  target: { scope: 'all' | 'rooms' | 'zone' };
  area?: ExclusionPlan;
};
type ExclusionPlan = ReturnType<typeof dreameShortcut> & { format: 2; id: string };
// `release` marks a hold made for one native shortcut run: it ends with that cleaning.
export type ShortcutIntent = {
  request: string;
  engine: string;
  shortcutId: number;
  stages: number;
  revision: string;
  baseRevision: string;
  expires: number;
};
type MapHoldPlan = { format: 4; shortcut: ExclusionPlan; release?: true; native?: ShortcutIntent };
export type Plan = { plan: ExclusionPlan | RegularPlan | MapHoldPlan; deviceProof: string };
export type Envelope = ReturnType<typeof dreameEnvelope>;
export type Snapshot = { snapshot: Record<string, unknown>; digest: string };
export type RunAccess = {
  scope: DreameScope;
  localDevice: string;
  seal(id: string, plan: Plan): Envelope;
  open(id: string, envelope: Envelope): Plan;
  sealRecovery(run: string, stage: number, value: Snapshot): Envelope;
  openRecovery(run: string, stage: number, envelope: Envelope): Snapshot;
  sealStageIntent(run: string, stage: number, value: unknown): Envelope;
  openStageIntent(run: string, stage: number, envelope: Envelope): unknown;
  sealStageWitness(run: string, stage: number, value: unknown): Envelope;
  openStageWitness(run: string, stage: number, envelope: Envelope): unknown;
};
export type Api = Pick<
  ControlPlane,
  | 'dreameActiveRun'
  | 'dreameHistoryRun'
  | 'dreameClaimManualControl'
  | 'dreameRunningControl'
  | 'dreameControlIntent'
  | 'dreameStopDispatch'
  | 'dreameRegularRoomsAvailable'
  | 'dreameExtendedExecutor'
  | 'dreameReadyExtendedExecutor'
  | 'dreameFinishManualControl'
  | 'dreameRecordStageIntent'
  | 'dreameStageObservation'
  | 'dreameStationProgress'
> &
  Partial<Pick<ControlPlane, 'dreameMapHoldExecutor' | 'dreameAdmitManual' | 'dreameSetLocalAuthority'>>;
type Endpoint = ReturnType<typeof dreameRunEndpoint>;
// quiet() is true while the cloud's head for the run ledger proves the last read is still current: an
// idle computer then keeps its heartbeat but stops reading the ledger every turn. readLedger() tells
// the head keeper when a read started and how it ended.
export type Context = {
  api: Api;
  node: string;
  access: RunAccess;
  bridge: Endpoint;
  quiet?: () => boolean;
  readLedger?: <T>(task: () => Promise<T>) => Promise<T>;
};
export const proof = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function mapHoldPlan(input: unknown): MapHoldPlan {
  const release = Object.hasOwn(jsonObject(input), 'release');
  const fields = ['format', 'shortcut', ...(release ? ['release'] : [])];
  if (release && Object.hasOwn(jsonObject(input), 'native')) fields.push('native');
  const { format, shortcut, release: flag, native } = document(input, fields);
  let intent: ShortcutIntent | undefined;
  if (fields.includes('native')) {
    const { request, engine, shortcutId, stages, revision, baseRevision, expires } = document(native, [
      'request',
      'engine',
      'shortcutId',
      'stages',
      'revision',
      'baseRevision',
      'expires',
    ]);
    if (
      !isUuid(request) ||
      !isUuid(engine) ||
      !proof(revision) ||
      typeof baseRevision !== 'string' ||
      !baseRevision ||
      baseRevision.length > 256 ||
      typeof expires !== 'number' ||
      !Number.isSafeInteger(expires) ||
      typeof stages !== 'number' ||
      !Number.isInteger(stages) ||
      stages < 1 ||
      stages > 6 ||
      typeof shortcutId !== 'number' ||
      !Number.isInteger(shortcutId) ||
      shortcutId < 26 ||
      shortcutId > 128
    )
      throw new Error('Invalid held shortcut intent');
    intent = { request, engine, shortcutId, stages, revision, baseRevision, expires };
  }
  const saved = jsonObject(shortcut);
  if (format !== 4 || saved.format !== 2 || !isUuid(saved.id) || (release && flag !== true))
    throw new Error('Invalid Dreame map hold plan');
  return {
    format,
    shortcut: { ...dreameShortcut(saved, saved.id), format: 2, id: saved.id },
    ...(release ? { release: true as const } : {}),
    ...(intent ? { native: intent } : {}),
  };
}

export function plan(input: unknown): Plan {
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

export function stageCount(plan: Plan['plan']) {
  if (plan.format === 4) return 1;
  if (plan.format === 2) return plan.sweepPasses == null ? 1 : 2;
  if (plan.format === 1) return 2;
  const { mode, sweepPasses, mopPasses, target } = plan;
  if (target.scope === 'all') {
    if (mode === 'sweep') return sweepPasses;
    if (mode === 'mop') return mopPasses;
    return mode === 'both' ? Math.max(sweepPasses, mopPasses) : sweepPasses + mopPasses;
  }
  return mode === 'sweepThenMop' || (mode === 'both' && sweepPasses !== mopPasses) ? 2 : 1;
}

/** The cleaning mode of the whole plan. Each stage sets the robot's own mode for itself. */
export function planProgram(plan: Plan['plan']): RegularPlan['mode'] | null {
  if (plan.format === 4) return null;
  return plan.format === 2 && plan.sweepPasses != null ? 'sweepThenMop' : (plan.mode as RegularPlan['mode']);
}

export function dreameRunAccess(scope: DreameScope, localDevice: string, key: Buffer): RunAccess {
  const data = (run: string | null, stage?: number) =>
    Buffer.from(
      JSON.stringify([
        stage === undefined ? 'HomeHub Dreame history plan v1' : 'HomeHub Dreame recovery v2',
        scope.origin,
        scope.home,
        scope.device,
        scope.floor,
        run,
        ...(stage === undefined ? [] : [stage]),
      ]),
    );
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
      return dreameEnvelope({
        v: 1,
        keyId,
        nonce: nonce.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'),
        ciphertext: ciphertext.toString('base64url'),
      });
    } finally {
      clear.fill(0);
    }
  }
  function open(aad: Buffer, sealed: Envelope): unknown {
    if (sealed.keyId !== keyId) throw new Error('Dreame coordinated plan key mismatch');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64url'), {
      authTagLength: 16,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
    const first = decipher.update(Buffer.from(sealed.ciphertext, 'base64url'));
    try {
      const last = decipher.final();
      const clear = Buffer.concat([first, last]);
      try {
        return JSON.parse(clear.toString('utf8'));
      } finally {
        clear.fill(0);
        last.fill(0);
      }
    } finally {
      first.fill(0);
    }
  }
  return {
    scope,
    localDevice,
    seal: (id, value) => seal(data(id), plan(value)),
    open: (id, sealed) => plan(open(data(id), sealed)),
    sealRecovery(id, stage, value) {
      return seal(data(id, stage), checkedSnapshot(value, id, stage, scope.floor));
    },
    openRecovery(id, stage, sealed) {
      return checkedSnapshot(open(data(id, stage), sealed), id, stage, scope.floor);
    },
    sealStageIntent: (id, stage, value) => seal(stageData(id, stage, 'intent'), value),
    openStageIntent: (id, stage, sealed) => open(stageData(id, stage, 'intent'), sealed),
    sealStageWitness: (id, stage, value) => seal(stageData(id, stage, 'witness'), value),
    openStageWitness: (id, stage, sealed) => open(stageData(id, stage, 'witness'), sealed),
  };
}

export function checkedSnapshot(value: unknown, run: string, stage: number, floor: string): Snapshot {
  const { snapshot, digest } = jsonObject(value);
  const fields = [
    'schema',
    'link',
    'floor',
    'plan',
    'planProof',
    'topology',
    'originalProof',
    'added',
    'restoreCustomized',
  ];
  if (Object.hasOwn(jsonObject(snapshot), 'mapOnly')) fields.push('mapOnly');
  const record = document(snapshot, fields);
  const link = document(record.link, ['run', 'epoch', 'stage', 'permit']);
  if (
    record.schema !== 1 ||
    record.floor !== floor ||
    !proof(record.originalProof) ||
    !proof(record.planProof) ||
    !isUuid(record.plan) ||
    typeof record.topology !== 'string' ||
    record.topology.length > 128 ||
    typeof record.restoreCustomized !== 'boolean' ||
    (fields.includes('mapOnly') && (record.mapOnly !== true || record.added === null || stage !== 0)) ||
    (record.added !== null &&
      (!Array.isArray(record.added) || record.added.length !== 4 || !record.added.every(Number.isSafeInteger))) ||
    link.run !== run ||
    !Number.isSafeInteger(link.epoch) ||
    link.stage !== stage ||
    !isUuid(link.permit) ||
    !proof(digest)
  )
    throw new Error('Dreame recovery snapshot scope changed');
  return { snapshot: record, digest };
}

export function decodeLedger(input: unknown) {
  if (input === null) return null;
  const {
    preferred,
    dispatcher,
    pendingHistory,
    lastHistory,
    candidate,
    serverNow,
    generation,
    recovery,
    observedEnd,
    cleanupPermit,
    cleanupUntil,
    controlPaused,
    boundarySuccessor,
    backupStopVerified,
    controlIntentProtocol,
    controlIntent: intent,
    stageIntentProtocol,
    stageIntentDigest,
    stageIntentAt,
    stageIntent,
    stageObservationProtocol,
    stageWitness,
    stopUnconfirmed,
    stationProgressProtocol,
    stationCleaningEnd,
    stationVerified,
    mapHoldProtocol,
    mapHold,
    mapHeld,
    nativeHoldControl,
    shortcutRequest,
    shortcutAdmitted,
    shortcutHeld,
    shortcutStopped,
    previousMapSignature,
    ...legacy
  } = jsonObject(input);
  const run = decodeDreameRun(legacy)!;
  if (
    !isUuid(preferred) ||
    (dispatcher !== null && !isUuid(dispatcher)) ||
    (pendingHistory !== null && !proof(pendingHistory)) ||
    (lastHistory !== null && !proof(lastHistory)) ||
    (run.stage === 0) !== (lastHistory === null) ||
    (candidate !== null && !isUuid(candidate)) ||
    (generation !== null && !isUuid(generation)) ||
    (observedEnd !== null && !proof(observedEnd)) ||
    (cleanupPermit !== null && !isUuid(cleanupPermit)) ||
    (cleanupUntil !== null && (typeof cleanupUntil !== 'string' || !Number.isFinite(Date.parse(cleanupUntil)))) ||
    (controlPaused !== undefined && typeof controlPaused !== 'boolean') ||
    (boundarySuccessor != null && !isUuid(boundarySuccessor)) ||
    typeof serverNow !== 'string' ||
    !Number.isFinite(Date.parse(serverNow))
  )
    throw new Error('Invalid Dreame history ledger');
  const time = (stamp: unknown) => {
    if (stamp === null) return null;
    if (typeof stamp !== 'string' || !(Date.parse(stamp) > 0)) throw new Error('Invalid shortcut time');
    return Date.parse(stamp);
  };
  if (shortcutRequest !== undefined && (!isUuid(shortcutRequest) || mapHold !== true))
    throw new Error('Invalid shortcut run');
  const shortcut = isUuid(shortcutRequest)
    ? {
        request: shortcutRequest,
        admitted: time(shortcutAdmitted),
        held: time(shortcutHeld),
        ...(shortcutStopped != null ? { stopped: time(shortcutStopped) } : {}),
      }
    : null;
  const controlIntent = intent == null ? null : jsonObject(intent);
  if (
    controlIntent &&
    (!Number.isSafeInteger(controlIntent.revision) ||
      Number(controlIntent.revision) < 1 ||
      !['pause', 'resume'].includes(String(controlIntent.action)) ||
      !['pending', 'applying', 'verified', 'unknown', 'cancelled'].includes(String(controlIntent.status)))
  )
    throw new Error('Invalid Dreame control intent');
  if (
    stageIntent != null &&
    (!proof(stageIntentDigest) || typeof stageIntentAt !== 'string' || !Number.isFinite(Date.parse(stageIntentAt)))
  )
    throw new Error('Invalid Dreame stage intent');
  if (stationCleaningEnd != null && !proof(stationCleaningEnd)) throw new Error('Invalid Dreame station evidence');
  return {
    ...run,
    preferred,
    dispatcher,
    pendingHistory,
    lastHistory,
    candidate,
    generation,
    observedEnd,
    serverNow,
    backupStopVerified: backupStopVerified === true,
    controlIntentProtocol: controlIntentProtocol === 1,
    controlIntent,
    stageIntentProtocol: stageIntentProtocol === 1,
    stageIntentDigest: proof(stageIntentDigest) ? stageIntentDigest : null,
    stageIntent: stageIntent == null ? null : dreameEnvelope(stageIntent),
    stageIntentAt: typeof stageIntentAt === 'string' ? stageIntentAt : null,
    stageObservationProtocol: stageObservationProtocol === 1,
    stationProgressProtocol: stationProgressProtocol === 1,
    stationCleaningEnd: stationCleaningEnd ?? null,
    stationVerified: stationVerified === true,
    mapHoldProtocol: mapHoldProtocol === 1,
    mapHold: mapHold === true,
    mapHeld: mapHeld === true,
    nativeHoldControl: nativeHoldControl === true,
    shortcut,
    previousMapSignature: isUuid(previousMapSignature) ? previousMapSignature : null,
    stopUnconfirmed: stopUnconfirmed === true,
    stageWitness: stageWitness == null ? null : dreameEnvelope(stageWitness),
    cleanupPermit,
    cleanupUntil,
    controlPaused: controlPaused === true,
    boundarySuccessor: boundarySuccessor ?? null,
    recovery: recovery === null ? null : dreameEnvelope(recovery),
    checkpoint: dreameEnvelope(legacy.checkpoint),
  };
}
export type Run = NonNullable<ReturnType<typeof decodeLedger>>;

export type Pending = {
  id: string;
  shortcut: string;
  executor: string;
  scope: DreameScope;
  total: number;
  checkpoint: Envelope;
  regular: boolean;
  extended: boolean;
  mapHold: boolean;
};

export function queued(value: unknown): Pending {
  const { id, shortcut, executor, scope, total, checkpoint, regular, extended, mapHold } = jsonObject(value);
  if (
    !isUuid(id) ||
    !isUuid(shortcut) ||
    !isUuid(executor) ||
    typeof total !== 'number' ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > (extended === true ? 6 : 2) ||
    (regular === true && extended !== true && total !== 2) ||
    (regular !== undefined && typeof regular !== 'boolean') ||
    (extended !== undefined && typeof extended !== 'boolean') ||
    (extended === true && regular !== true) ||
    (mapHold !== undefined && typeof mapHold !== 'boolean') ||
    (mapHold === true && (regular === true || total !== 1))
  )
    throw new Error('Invalid pending Dreame submission');
  const binding = jsonObject(scope);
  if (
    !isUuid(binding.home) ||
    !isUuid(binding.device) ||
    typeof binding.origin !== 'string' ||
    typeof binding.floor !== 'string'
  )
    throw new Error('Invalid pending Dreame scope');
  return {
    id,
    shortcut,
    executor,
    total,
    regular: regular === true,
    extended: extended === true,
    mapHold: mapHold === true,
    checkpoint: dreameEnvelope(checkpoint),
    scope: { origin: binding.origin, home: binding.home, device: binding.device, floor: binding.floor },
  };
}
