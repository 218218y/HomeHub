import type { Condition } from './problem-log.mts';

// What is not in order on this computer, from its own status. Everything here is given; nothing is read or asked.

interface Status {
  apps: readonly { id: string; status: string; reason: string | null }[];
  automaticBackup: { status: string };
  restoreRecovery: { status: string };
  operationJournal: string;
  eventJournal: { status: string };
  cluster: { mode: string; state: string; paused?: boolean };
  lan: {
    configError: unknown;
    listeners: readonly { id: string; path?: unknown; enabled?: unknown; listening?: unknown }[];
  };
}

const minute = 60_000;
/** An update, a restart of Windows and a short loss of the network pass by themselves within this time. */
const components = ['retrying', 'degraded', 'conflict', 'invalid'];
const backups: Record<string, string> = {
  failed: 'backupFailed',
  insufficientSpace: 'backupNoSpace',
  invalidPolicy: 'backupPolicy',
};
const cloud: Record<string, string> = {
  offline: 'cloudOffline',
  signInRequired: 'cloudSignIn',
  denied: 'cloudDenied',
  pending: 'cloudPending',
  configurationError: 'cloudSettings',
};
/** The services accept a command for a few seconds only, and a shared schedule before its moment is refused. */
const clockLimit = 2_000;

/** `clockError` is how far the clock of this computer is ahead of the true time, in milliseconds. Null if not known. */
export function systemConditions(status: Status, clockError: number | null): Condition[] {
  const found: Condition[] = [];
  const add = (key: string, code: string, patience: number, app = 'platform', amount?: number) =>
    found.push({ key, code, app, patience, ...(amount !== undefined && { amount }) });

  for (const { id, status: state, reason } of status.apps)
    if (components.includes(state) || reason === 'versionRecoveryRequired')
      add('component ' + id, reason ?? state, 5 * minute, id);
  if (status.restoreRecovery.status !== 'clear') add('restore', 'restoreRecovery', 10 * minute);
  const backup = backups[status.automaticBackup.status];
  if (backup) add('backup', backup, 0);
  if ([status.operationJournal, status.eventJournal.status].includes('journalUnavailable'))
    add('journal', 'journalUnavailable', 5 * minute);
  const { mode, state, paused } = status.cluster;
  const disconnected = mode === 'replica' && !paused && cloud[state];
  if (disconnected) add('cloud', disconnected, 15 * minute);
  if (status.lan.configError) add('gateway', 'gatewaySettings', 5 * minute, 'gateway');
  for (const { id, path, enabled, listening } of status.lan.listeners)
    if (enabled && !listening)
      add('gateway ' + id, path === 'remote' ? 'gatewayRemote' : 'gatewayLocal', 10 * minute, 'gateway');
  if (clockError !== null && Math.abs(clockError) >= clockLimit)
    add(
      'clock',
      clockError > 0 ? 'clockAhead' : 'clockBehind',
      0,
      'platform',
      Math.round(Math.abs(clockError) / 100) / 10,
    );
  return found;
}
