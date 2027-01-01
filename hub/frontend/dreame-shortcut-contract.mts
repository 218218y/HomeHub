// The Hub uses the existing Dreame v1 session and receipt endpoints.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const dreameIdentity = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const phases = ['idle', 'docked', 'cleaning', 'paused', 'returning', 'error', 'stationBusy', 'unknown'] as const;
const connections = [
  'signedOut',
  'connecting',
  'selectDevice',
  'online',
  'stale',
  'reconnecting',
  'reauthRequired',
] as const;
const kinds = ['start', 'pause', 'resume', 'dock', 'stop'] as const;
const receipts = [
  'accepted',
  'verified',
  'unknown',
  'submitted',
  'settingsChanged',
  'stopUnconfirmed',
  'runChanged',
  'partial',
  'preparing',
  'pending',
  'rejected',
  'notDispatched',
] as const;
const coordinatedKinds = { pause: 'coordinatedPause', resume: 'coordinatedResume', stop: 'coordinatedStop' } as const;

export type DreameKind = (typeof kinds)[number];
export type DreameIntent = { id: string; issuedAt: number; kind: DreameKind; run?: string };
/** A setting of the robot, which a rule of the home may change beside any work. The home page has no button for it. */
export type DreameSettingIntent = { id: string; issuedAt: number; childLock: boolean };
export type DreameShortcutSnapshot = {
  device: { id: string; name: string };
  runtimeGeneration?: string;
  connection: (typeof connections)[number];
  phase: (typeof phases)[number];
  battery?: number;
  /** Percent of the current stage of the cleaning, once the robot reported it. */
  cleaningProgress?: number;
  /** Percent of the floor that the map shows as cleaned, while the robot reported none. */
  cleaningEstimate?: number;
  cleaningTask?: { stage: number; stages: number };
  cleaningScope?: 'all' | 'rooms' | 'zone';
  /** What can be done next with the present job, also while the robot is at the station. */
  jobControl?: 'pause' | 'resume';
  canCancel: boolean;
  workActive: boolean;
  coordinationArmed?: boolean;
  coordinationUnknown?: boolean;
  sharedRun?: {
    id: string;
    state: 'ready' | 'dispatching' | 'review' | 'cancel_review';
    controlPaused: boolean;
    durableControl?: boolean;
    mapHold?: 'applying' | 'held' | 'review' | 'removing';
    nativeHoldControl?: boolean;
    mapHeld?: boolean;
    controlIntent?: {
      action: 'pause' | 'resume';
      status: 'pending' | 'applying' | 'verified' | 'unknown' | 'cancelled';
    };
  };
};

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => {
  throw new Error('Invalid Dreame shortcut response');
};
function oneOf<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  return choices.find(choice => value === choice) ?? invalid();
}

function percent(value: unknown): number | undefined {
  if (value == null) return undefined;
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : invalid();
}

export function dreameSessionPath(id: string) {
  if (!dreameIdentity(id)) throw new Error('Invalid Dreame robot identity');
  return '/api/v1/session?homeShortcut=' + id;
}

export function decodeDreameShortcut(id: string, payload: unknown): DreameShortcutSnapshot | null {
  if (!dreameIdentity(id) || !object(payload) || (payload.apiVersion !== undefined && payload.apiVersion !== 1))
    return invalid();
  const snapshot = payload.snapshot;
  if (snapshot === null) return null; // The local relay already validated the selected robot.
  if (!object(snapshot)) return invalid();
  const connection = oneOf(snapshot.connection, connections);
  const phase = oneOf(snapshot.phase, phases);
  const device = snapshot.device;
  if (device == null) return null;
  if (!object(device) || !dreameIdentity(device.id) || typeof device.name !== 'string') return invalid();
  if (device.id !== id) return null;
  const generation = snapshot.runtimeGeneration;
  if (generation != null && !dreameIdentity(generation)) return invalid();
  const battery = percent(snapshot.battery);
  const cleaningProgress = percent(snapshot.cleaningProgress);
  const cleaningEstimate = percent(snapshot.cleaningEstimate);
  const task = object(snapshot.cleaningTask) ? snapshot.cleaningTask : {};
  const { stage, stages } = task;
  const cleaningTask =
    typeof stage === 'number' && typeof stages === 'number' && stage >= 1 && stage <= stages
      ? { stage, stages }
      : undefined;
  const suppliedScope = snapshot.cleaningScope;
  const cleaningScope = suppliedScope == null ? undefined : oneOf(suppliedScope, ['all', 'rooms', 'zone']);
  const suppliedControl = snapshot.jobControl;
  const jobControl = suppliedControl == null ? undefined : oneOf(suppliedControl, ['pause', 'resume']);
  const active = snapshot.workActive;
  const cancel = snapshot.canCancel;
  if ((active != null && typeof active !== 'boolean') || (cancel != null && typeof cancel !== 'boolean'))
    return invalid();
  const coordinationArmed = snapshot.coordinationArmed === true;
  let sharedRun: DreameShortcutSnapshot['sharedRun'];
  if (coordinationArmed && snapshot.sharedRun != null) {
    const run = snapshot.sharedRun;
    if (!object(run) || !dreameIdentity(run.id) || typeof run.controlPaused !== 'boolean') return invalid();
    const intent = run.controlIntent;
    if (intent != null && !object(intent)) return invalid();
    sharedRun = {
      id: run.id,
      state: oneOf(run.state, ['ready', 'dispatching', 'review', 'cancel_review']),
      controlPaused: run.controlPaused,
      ...(run.durableControl === true && { durableControl: true }),
      ...(run.mapHold != null && { mapHold: oneOf(run.mapHold, ['applying', 'held', 'review', 'removing']) }),
      ...(run.nativeHoldControl === true && { nativeHoldControl: true }),
      ...(run.mapHeld === true && { mapHeld: true }),
      ...(intent && {
        controlIntent: {
          action: oneOf(intent.action, ['pause', 'resume']),
          status: oneOf(intent.status, ['pending', 'applying', 'verified', 'unknown', 'cancelled']),
        },
      }),
    };
  }
  const workActive = active ?? ['cleaning', 'paused', 'returning', 'stationBusy'].includes(phase);
  return {
    device: { id, name: device.name },
    connection,
    phase,
    workActive,
    canCancel: cancel ?? workActive,
    ...(typeof generation === 'string' && { runtimeGeneration: generation }),
    ...(battery !== undefined && { battery }),
    ...(cleaningProgress !== undefined && { cleaningProgress }),
    ...(cleaningEstimate !== undefined && { cleaningEstimate }),
    ...(cleaningTask && { cleaningTask }),
    ...(cleaningScope && { cleaningScope }),
    ...(jobControl && { jobControl }),
    ...(coordinationArmed && { coordinationArmed }),
    ...(snapshot.coordinationUnknown === true && { coordinationUnknown: true }),
    ...(sharedRun && { sharedRun }),
  };
}

export function dreameCsrf(payload: unknown): string {
  if (!object(payload) || !dreameIdentity(payload.csrf)) return invalid();
  return payload.csrf;
}

export function dreameShortcutActions(snapshot: DreameShortcutSnapshot): readonly DreameKind[] {
  const { connection, phase, workActive, canCancel, sharedRun } = snapshot;
  const reported = snapshot.jobControl ?? (phase === 'cleaning' ? 'pause' : phase === 'paused' ? 'resume' : undefined);
  const actions: DreameKind[] = [];
  if (sharedRun?.mapHold) {
    if (sharedRun.nativeHoldControl !== true) return actions;
    if (sharedRun.mapHold !== 'held' || snapshot.coordinationUnknown) {
      return sharedRun.mapHeld && canCancel && (connection === 'online' || connection === 'stale') ? ['stop'] : actions;
    }
  } else if (sharedRun) {
    if (connection === 'online' && sharedRun.durableControl && sharedRun.state !== 'cancel_review') {
      const intent = sharedRun.controlIntent;
      actions.push(
        intent && ['pending', 'applying', 'unknown'].includes(intent.status)
          ? intent.action === 'pause'
            ? 'resume'
            : 'pause'
          : reported === 'resume' || sharedRun.controlPaused
            ? 'resume'
            : 'pause',
      );
    }
    if ((connection === 'online' || connection === 'stale') && sharedRun.state !== 'cancel_review')
      actions.push('stop');
    return actions;
  }
  if (connection === 'online') {
    if (reported) actions.push(reported);
    else if (!workActive && (phase === 'idle' || phase === 'docked')) {
      actions.push('start');
      if (phase === 'idle') actions.push('dock');
    }
  }
  if ((connection === 'online' || connection === 'stale') && canCancel && phase !== 'stationBusy') actions.push('stop');
  return actions;
}

/** Whether the robot can be told this as it is now. */
export function dreameAccepts(snapshot: DreameShortcutSnapshot, intent: DreameIntent | DreameSettingIntent): boolean {
  if ('childLock' in intent) return snapshot.connection === 'online';
  return intent.run ? !snapshot.sharedRun?.mapHold : dreameShortcutActions(snapshot).includes(intent.kind);
}

export function readDreameIntent(value: unknown): DreameIntent {
  if (
    !object(value) ||
    Object.keys(value).some(key => !['id', 'issuedAt', 'kind', 'run'].includes(key)) ||
    !dreameIdentity(value.id) ||
    typeof value.issuedAt !== 'number' ||
    !Number.isSafeInteger(value.issuedAt) ||
    value.issuedAt < 0
  ) {
    throw new Error('Invalid Dreame shortcut command');
  }
  const kind = oneOf(value.kind, kinds);
  if ('run' in value) {
    if (!dreameIdentity(value.run) || !(kind in coordinatedKinds)) throw new Error('Invalid Dreame shortcut run');
    return { id: value.id, issuedAt: value.issuedAt, kind, run: value.run };
  }
  return { id: value.id, issuedAt: value.issuedAt, kind };
}

export function dreameCommandBody(deviceId: string, intent: DreameIntent | DreameSettingIntent) {
  const { id, issuedAt } = intent;
  if ('childLock' in intent) {
    const setting = { kind: 'childLock', value: intent.childLock };
    return { deviceId, id, issuedAt, command: { kind: 'setting', setting } };
  }
  const { kind, run } = intent;
  if (run && (kind === 'pause' || kind === 'resume' || kind === 'stop'))
    return { deviceId, id, issuedAt, command: { kind: coordinatedKinds[kind], run } };
  return { deviceId, id, issuedAt, command: { kind } };
}

export function decodeDreameShortcutReceipt(id: string, payload: unknown) {
  if (!object(payload) || payload.id !== id) return invalid();
  return { id, status: oneOf(payload.status, receipts) };
}
