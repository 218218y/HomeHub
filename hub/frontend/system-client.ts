import { boundedJson } from '../../shared/ui/react/device-client.ts';
import { isProblem, type Problems } from '../../shared/contracts/home-problems.mts';
import { serviceFetch, serviceNow } from '../../shared/ui/react/service-clock.ts';

export const labels: Readonly<Record<string, string>> = {
  ready: 'פעיל',
  degraded: 'תקינות חלקית',
  starting: 'בהפעלה',
  retrying: 'ממתין לניסיון חוזר',
  conflict: 'הפורט תפוס',
  stopped: 'עצור',
  maintenance: 'בתחזוקה',
  missing: 'טרם הותקן',
  invalid: 'מצב התקנה פגום',
};
export class SystemRequestError extends Error {
  readonly status: number;

  constructor(status: number, issue: unknown) {
    super(operationFailure(issue));
    this.status = status;
  }
}

type Decoder<T> = (value: unknown) => T;

async function api<T>(route: string, decode: Decoder<T>, options?: RequestInit): Promise<T> {
  const response = await serviceFetch('/api/v1/system/' + route, { cache: 'no-store', ...options });
  if (response.ok) {
    const value = await boundedJson(response);
    if (value === null) throw new Error('Invalid system reply');
    return decode(value);
  }
  throw new SystemRequestError(response.status, await boundedJson(response, 64 * 1024).catch(() => null));
}

export function operationFailure(issue: unknown) {
  const { errorCode, errorId } = record(issue) ? issue : {};
  const messages: Readonly<Record<string, string>> = {
    snapshotChanged: 'הנתונים השתנו בזמן הגיבוי. נסו שוב לאחר שהפעולה הנוכחית תסתיים.',
    accessDenied: 'לא ניתן לגשת לקובץ הנדרש.',
    fileMissing: 'קובץ נדרש חסר.',
    resourceBusy: 'משאב נדרש נמצא בשימוש.',
    diskFull: 'אין מספיק מקום פנוי.',
    databaseFailed: 'מסד הנתונים לא השלים את הפעולה.',
    ioFailed: 'אירעה שגיאה בגישה לאחסון.',
    responseUnavailable: 'תשובת הפעולה אינה זמינה. ייתכן שהפעולה בוצעה; בדקו את מצבה לפני ניסיון נוסף.',
    diagnosticsUnavailable: 'לא ניתן לקבל את פרטי התקלה. בדקו את מצב הפעולה לפני ניסיון נוסף.',
  };
  const message =
    typeof errorCode === 'string' && Object.hasOwn(messages, errorCode)
      ? messages[errorCode]!
      : 'הפעולה נכשלה. אפשר לבדוק את יומן הפעולות.';
  return validId(errorId) ? message + ' מזהה תקלה ' + errorId : message;
}

export const refreshTime = 5000;

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const text = (value: unknown): value is string => typeof value === 'string';
const date = (value: unknown): value is string => text(value) && Number.isFinite(Date.parse(value));
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const nullable = (value: unknown, check: (input: unknown) => boolean) => value === null || check(value);
const optional = (value: unknown, check: (input: unknown) => boolean) => value === undefined || check(value);

type AppId = string;
const appId = (value: unknown): value is AppId => text(value) && /^[a-z][a-z0-9-]{0,31}$/.test(value);
const statuses = ['queued', 'running', 'completed', 'failed', 'interrupted'] as const;
export type JobStatus = (typeof statuses)[number];

interface Version {
  version: string;
  buildId: string;
}
export interface AppStatus {
  id: AppId;
  label: string;
  url: string;
  port: number;
  status: string;
  active: Version | null;
  previous: Version | null;
  desired: 'running' | 'stopped' | null;
  processId: number | null;
  startedAt: string | null;
  checkedAt: string | null;
  reason: string | null;
  inMaintenance: boolean;
  recovery: { failures: number; nextAttemptAt: string | null } | null;
  dependency?: { ready: boolean };
}

export interface SystemStatus {
  apiVersion: 1;
  apps: AppStatus[];
  operationJournal?: string;
  eventJournal?: { status: string; discarded?: number };
  versionRecovery?: { id: string }[];
  restoreRecovery?: { status: string };
  cluster?: {
    mode: 'standalone' | 'shadow' | 'replica';
    state: string;
    name: string | null;
    lastSync: string | null;
    writeReady: false;
  };
}

export interface SystemEvent {
  date: string;
  id: string;
  action: string;
  outcome: string;
}
export interface SystemBackup {
  id: string;
  createdAt: string;
  apps: AppId[];
  portable: boolean;
  automatic: boolean;
  transfer?: boolean;
}
export interface MaintenanceJob {
  id: string;
  action: string;
  args: string[];
  status: JobStatus;
  queuedAt: string;
  result?: unknown;
  errorCode?: string;
  errorId?: string;
}

/** A browser that is signed in to the gateway of this computer. */
export interface SignedInDevice {
  id: string;
  account: string;
  device: string | null;
  address: string;
  path: 'local' | 'remote' | null;
  remembered: boolean;
  signedInAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string;
}

type ClusterAdapter = 'climate' | 'lighting';
export interface ClusterConfiguration {
  revisions: Record<ClusterAdapter | 'catalog', number>;
  devices: { id: string; adapter: ClusterAdapter; name: string; room: string }[];
  climate: SharedDefinition[];
  lighting: SharedDefinition[];
}
interface SharedDefinition {
  id: string;
  kind: 'group' | 'profile' | 'schedule';
  name: string;
  enabled: boolean | null;
}

function checked<T>(input: unknown, valid: boolean | undefined): T {
  if (!valid) throw new Error('תשובת המערכת אינה תקינה.');
  return input as T;
}

const version = (value: unknown) => record(value) && text(value.version) && validId(value.buildId);
const recovery = (value: unknown) => record(value) && integer(value.failures) && nullable(value.nextAttemptAt, date);
const healthUrl = (url: unknown, port: number) =>
  text(url) && url.startsWith('http://127.0.0.1:' + port + '/') && !/[\\\s]/u.test(url);

function app(value: unknown): value is AppStatus {
  return (
    record(value) &&
    appId(value.id) &&
    text(value.label) &&
    integer(value.port) &&
    value.port > 0 &&
    value.port <= 65535 &&
    healthUrl(value.url, value.port) &&
    text(value.status) &&
    Object.hasOwn(labels, value.status) &&
    nullable(value.active, version) &&
    nullable(value.previous, version) &&
    nullable(value.processId, integer) &&
    (value.desired === null || value.desired === 'running' || value.desired === 'stopped') &&
    nullable(value.startedAt, date) &&
    nullable(value.checkedAt, date) &&
    nullable(value.reason, text) &&
    typeof value.inMaintenance === 'boolean' &&
    nullable(value.recovery, recovery) &&
    optional(value.dependency, item => record(item) && typeof item.ready === 'boolean')
  );
}

function status(value: unknown): SystemStatus {
  return checked(
    value,
    record(value) &&
      value.apiVersion === 1 &&
      Array.isArray(value.apps) &&
      value.apps.every(app) &&
      new Set(value.apps.map(item => item.id)).size === value.apps.length &&
      optional(value.operationJournal, text) &&
      optional(value.eventJournal, item => record(item) && text(item.status) && optional(item.discarded, integer)) &&
      optional(value.versionRecovery, item => Array.isArray(item) && item.every(row => record(row) && appId(row.id))) &&
      optional(value.restoreRecovery, item => record(item) && text(item.status)) &&
      optional(
        value.cluster,
        item =>
          record(item) &&
          (item.mode === 'standalone' || item.mode === 'shadow' || item.mode === 'replica') &&
          text(item.state) &&
          nullable(item.name, text) &&
          nullable(item.lastSync, date) &&
          item.writeReady === false,
      ),
  );
}

function clusterConfiguration(value: unknown): ClusterConfiguration | null {
  const uuid = (item: unknown) => text(item) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item);
  const definitions = (items: unknown, namedKind: 'group' | 'profile') =>
    Array.isArray(items) &&
    items.length <= 1875 &&
    items.every(
      row =>
        record(row) &&
        uuid(row.id) &&
        text(row.name) &&
        (row.kind === 'schedule' ? typeof row.enabled === 'boolean' : row.kind === namedKind && row.enabled === null),
    );
  const frame = checked<{ data: ClusterConfiguration | null }>(
    value,
    record(value) &&
      value.apiVersion === 1 &&
      nullable(
        value.data,
        data =>
          record(data) &&
          record(data.revisions) &&
          integer(data.revisions.catalog) &&
          integer(data.revisions.climate) &&
          integer(data.revisions.lighting) &&
          Array.isArray(data.devices) &&
          data.devices.length <= 200 &&
          data.devices.every(
            row =>
              record(row) &&
              uuid(row.id) &&
              text(row.name) &&
              text(row.room) &&
              (row.adapter === 'climate' || row.adapter === 'lighting'),
          ) &&
          definitions(data.climate, 'group') &&
          definitions(data.lighting, 'profile'),
      ),
  );
  return frame.data;
}

function events(value: unknown): SystemEvent[] {
  return checked(
    value,
    Array.isArray(value) &&
      value.every(item => record(item) && date(item.date) && text(item.id) && text(item.action) && text(item.outcome)),
  );
}

function backups(value: unknown): SystemBackup[] {
  return checked(
    value,
    Array.isArray(value) &&
      value.every(
        item =>
          record(item) &&
          validId(item.id) &&
          date(item.createdAt) &&
          Array.isArray(item.apps) &&
          item.apps.every(appId) &&
          typeof item.portable === 'boolean' &&
          typeof item.automatic === 'boolean' &&
          optional(item.transfer, value => typeof value === 'boolean'),
      ),
  );
}

function devices(value: unknown): SignedInDevice[] {
  const frame = checked<{ devices: SignedInDevice[] }>(
    value,
    record(value) &&
      value.apiVersion === 1 &&
      Array.isArray(value.devices) &&
      value.devices.length <= 128 &&
      value.devices.every(
        item =>
          record(item) &&
          validId(item.id) &&
          text(item.account) &&
          nullable(item.device, text) &&
          text(item.address) &&
          (item.path === null || item.path === 'local' || item.path === 'remote') &&
          typeof item.remembered === 'boolean' &&
          nullable(item.signedInAt, date) &&
          nullable(item.lastUsedAt, date) &&
          date(item.expiresAt),
      ),
  );
  return frame.devices;
}

function isJob(value: unknown): value is MaintenanceJob {
  return (
    record(value) &&
    validId(value.id) &&
    text(value.action) &&
    Array.isArray(value.args) &&
    value.args.length > 0 &&
    value.args.every(text) &&
    statuses.some(status => status === value.status) &&
    date(value.queuedAt) &&
    optional(value.errorCode, text) &&
    optional(value.errorId, validId)
  );
}

export const pendingJob = (job: MaintenanceJob) => job.status === 'queued' || job.status === 'running';
export const readStatus = (signal: AbortSignal) => api('status', status, { signal });
export const readClusterConfiguration = (signal: AbortSignal) =>
  api('cluster/configuration', clusterConfiguration, { signal });
export const readEvents = (signal: AbortSignal) => api('events', events, { signal });
const problems = (value: unknown) =>
  checked<Problems>(
    value,
    record(value) &&
      value.apiVersion === 1 &&
      integer(value.mark) &&
      typeof value.now === 'number' &&
      Array.isArray(value.problems) &&
      value.problems.every(isProblem),
  );
export const readProblems = (signal: AbortSignal) => api('problems', problems, { signal });
/** Tells that somebody read the list as it was at this mark. */
export const markProblemsSeen = (mark: number) =>
  api('problems/seen/' + mark, problems, {
    method: 'POST',
    headers: { 'X-HomeHub-Client': 'management' },
    signal: AbortSignal.timeout(10000),
  });
export const readBackups = (signal: AbortSignal) => api('backups', backups, { signal });
export const readDevices = (signal: AbortSignal) => api('devices', devices, { signal });
export const removeDevice = (id: string) =>
  api(
    'devices/' + id + '/remove',
    value => checked<{ removed: string }>(value, record(value) && value.removed === id),
    {
      method: 'POST',
      headers: { 'X-HomeHub-Client': 'management' },
      signal: AbortSignal.timeout(10000),
    },
  );
export const readOperations = (signal: AbortSignal) =>
  api('operations', value => checked<MaintenanceJob[]>(value, Array.isArray(value) && value.every(isJob)), { signal });
export const readOperation = (id: string, signal: AbortSignal) =>
  api('operations/' + id, value => checked<MaintenanceJob>(value, isJob(value) && value.id === id), { signal });

export function newOperationId(now = serviceNow()) {
  return (
    'ff' +
    now.toString(16).padStart(12, '0') +
    Array.from(crypto.getRandomValues(new Uint8Array(9)), byte => byte.toString(16).padStart(2, '0')).join('')
  );
}

export function submitOperation(route: string, id: string, signal: AbortSignal) {
  return api(route, value => checked<MaintenanceJob>(value, isJob(value) && id === value.id), {
    method: 'POST',
    headers: { 'X-HomeHub-Client': 'management', Prefer: 'respond-async', 'Idempotency-Key': id },
    signal,
  });
}

function operationFollowup(result: unknown) {
  const reauthenticate =
    record(result) && Array.isArray(result.reauthenticate) && result.reauthenticate.includes('dreame');
  const restart =
    record(result) &&
    (result.restartPending === true || (Array.isArray(result.restartPending) && result.restartPending.length > 0));
  const currentVersion = record(result) && Array.isArray(result.currentVersion) && result.currentVersion.length > 0;
  return { reauthenticate, restart, currentVersion };
}

export function operationNoticeKind(job: MaintenanceJob) {
  if (pendingJob(job)) return 'pending';
  const { reauthenticate, restart } = operationFollowup(job.result);
  return job.status !== 'completed' || reauthenticate || restart ? 'warning' : 'success';
}

export function operationResult(job: MaintenanceJob): string {
  if (job.status === 'interrupted') return 'הפעולה נקטעה. בדקו את מצב הרכיב ואת היומן.';
  if (job.status === 'failed') return operationFailure(job);
  if (job.status !== 'completed') return 'הפעולה מתבצעת…';
  if (record(job.result)) {
    if (job.action === 'backup' && validId(job.result.id)) return 'הגיבוי נשמר. מזהה גיבוי ' + job.result.id;
    const { reauthenticate, restart, currentVersion } = operationFollowup(job.result);
    return [
      reauthenticate ? 'השחזור הושלם.' : 'הפעולה הושלמה.',
      currentVersion && 'גרסת הגיבוי כבר אינה מותקנת, ולכן הנתונים שוחזרו לגרסה הפעילה.',
      reauthenticate && 'יש להתחבר מחדש ל־Dreame.',
      restart && 'הפעלת הרכיב עדיין ממתינה.',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return 'הפעולה הושלמה.';
}
