// The Hub uses the existing Dreame v1 session and receipt endpoints.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const dreameIdentity = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const phases = ['idle', 'docked', 'cleaning', 'paused', 'returning', 'error', 'stationBusy', 'unknown'] as const;
const connections = ['signedOut', 'connecting', 'selectDevice', 'online', 'stale', 'reconnecting', 'reauthRequired'] as const;
const kinds = ['start', 'pause', 'resume', 'dock', 'stop'] as const;
const receipts = ['accepted', 'verified', 'unknown', 'submitted', 'settingsChanged', 'stopUnconfirmed', 'partial', 'preparing', 'pending', 'rejected', 'notDispatched'] as const;

export type DreameKind = typeof kinds[number];
export type DreameIntent = { id: string; issuedAt: number; kind: DreameKind };
export type DreameShortcutSnapshot = {
  device: { id: string; name: string };
  connection: typeof connections[number];
  phase: typeof phases[number];
  battery?: number;
  cleaningScope?: 'all' | 'rooms' | 'zone';
  canCancel: boolean;
  workActive: boolean;
};

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => { throw new Error('Invalid Dreame shortcut response'); };
function oneOf<const T extends readonly string[]>(value: unknown, choices: T): T[number] {
  return choices.find(choice => value === choice) ?? invalid();
}

export function dreameSessionPath(id: string) {
  if (!dreameIdentity(id)) throw new Error('Invalid Dreame robot identity');
  return '/api/v1/session?homeShortcut=' + id;
}

export function decodeDreameShortcut(id: string, payload: unknown): DreameShortcutSnapshot | null {
  if (!dreameIdentity(id) || !object(payload) || (payload.apiVersion !== undefined && payload.apiVersion !== 1)) return invalid();
  const snapshot = payload.snapshot;
  if (snapshot === null) return null; // The local relay already validated the selected robot.
  if (!object(snapshot)) return invalid();
  const connection = oneOf(snapshot.connection, connections);
  const phase = oneOf(snapshot.phase, phases);
  const device = snapshot.device;
  if (device == null) return null;
  if (!object(device) || !dreameIdentity(device.id) || typeof device.name !== 'string') return invalid();
  if (device.id !== id) return null;
  const battery = snapshot.battery;
  if (battery != null && (typeof battery !== 'number' || !Number.isFinite(battery) || battery < 0 || battery > 100)) return invalid();
  const suppliedScope = snapshot.cleaningScope;
  const cleaningScope = suppliedScope == null ? undefined : oneOf(suppliedScope, ['all', 'rooms', 'zone']);
  const active = snapshot.workActive;
  const cancel = snapshot.canCancel;
  if ((active != null && typeof active !== 'boolean') || (cancel != null && typeof cancel !== 'boolean')) return invalid();
  const workActive = active ?? ['cleaning', 'paused', 'returning', 'stationBusy'].includes(phase);
  return { device: { id, name: device.name }, connection, phase, workActive, canCancel: cancel ?? workActive,
    ...(battery != null && { battery }), ...(cleaningScope && { cleaningScope }) };
}

export function dreameCsrf(payload: unknown): string {
  if (!object(payload) || !dreameIdentity(payload.csrf)) return invalid();
  return payload.csrf;
}

export function dreameShortcutActions(snapshot: DreameShortcutSnapshot): readonly DreameKind[] {
  const { connection, phase, workActive, canCancel } = snapshot;
  const actions: DreameKind[] = [];
  if (connection === 'online') {
    if (phase === 'cleaning') actions.push('pause');
    else if (phase === 'paused') actions.push('resume');
    else if (!workActive && (phase === 'idle' || phase === 'docked')) {
      actions.push('start');
      if (phase === 'idle') actions.push('dock');
    }
  }
  if ((connection === 'online' || connection === 'stale') && canCancel && phase !== 'stationBusy') actions.push('stop');
  return actions;
}

export function readDreameIntent(value: unknown): DreameIntent {
  if (!object(value) || Object.keys(value).length !== 3 || !dreameIdentity(value.id) ||
      typeof value.issuedAt !== 'number' || !Number.isSafeInteger(value.issuedAt) || value.issuedAt < 0) {
    throw new Error('Invalid Dreame shortcut command');
  }
  return { id: value.id, issuedAt: value.issuedAt, kind: oneOf(value.kind, kinds) };
}

export function dreameCommandBody(deviceId: string, { id, issuedAt, kind }: DreameIntent) {
  return { deviceId, id, issuedAt, command: { kind } };
}

export function decodeDreameShortcutReceipt(id: string, payload: unknown) {
  if (!object(payload) || payload.id !== id) return invalid();
  return { id, status: oneOf(payload.status, receipts) };
}
