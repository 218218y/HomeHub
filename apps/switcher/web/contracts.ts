import {
  appMount,
  array,
  bool,
  decode,
  deviceClient,
  nullable,
  num,
  object,
  optionalOutcome,
  str,
} from '../../../shared/ui/react/device-client.ts';
import type { CommandOutcome } from '../../../shared/ui/react/device-client.ts';

type ScheduleSummary = { active: number; stale: boolean; next: { at: number; action: string } | null };
export type Device = {
  id: string;
  name: string;
  alias: string;
  room: string;
  model: string;
  favorite: number | boolean;
  online: boolean;
  busy: boolean;
  auth_required: boolean;
  state: string | null;
  watts: number | null;
  load_seconds?: Record<string, number>;
  energy?: boolean;
  remaining: string | null;
  reading_age: number | null;
  source: string | null;
  tcp: boolean | null;
  power: boolean;
  timer: boolean;
  schedules: boolean;
  auto_shutdown: boolean;
  auto_seconds: number | null;
  schedule_summary: ScheduleSummary | null;
};
type SwitchEvent = {
  name: string;
  device_id: string;
  action: string;
  result: string;
  at: number;
  /** Why the device changed, for a change that was not asked for here. */
  cause: string | null;
  /** The length of the run that ended. */
  seconds: number | null;
};
/** A command of this computer that waits for a look at the device. */
export type Alert = SwitchEvent & { id: number };
/** A line of the log, told by this computer, by the home computer or by another one of the home. */
export type LogEvent = SwitchEvent & { id: string; place: string };
export type Log = { events: LogEvent[]; shared: boolean };
export type Snapshot = { discovery: string; storage_error: boolean; devices: Device[]; alerts: Alert[] };
export type Slot = {
  id: string;
  start: string;
  end: string;
  start_at: string | null;
  end_at: string | null;
  days: number[];
  editable: boolean;
  enabled: boolean;
};
export type Plan = { items: Slot[]; revision: string; read_at: number };
export type Result = { result: string; outcome?: CommandOutcome };

const next = (x: unknown): x is NonNullable<ScheduleSummary['next']> => object(x) && num(x.at) && str(x.action);
const summary = (x: unknown): x is ScheduleSummary =>
  object(x) && num(x.active) && bool(x.stale) && nullable(x.next, next);
const uid = (x: unknown): x is string => str(x) && /^[a-z0-9_-]+$/i.test(x);
const device = (x: unknown): x is Device =>
  object(x) &&
  uid(x.id) &&
  str(x.name) &&
  str(x.alias) &&
  str(x.room) &&
  str(x.model) &&
  (bool(x.favorite) || x.favorite === 0 || x.favorite === 1) &&
  bool(x.online) &&
  bool(x.busy) &&
  bool(x.auth_required) &&
  nullable(x.state, str) &&
  nullable(x.watts, num) &&
  (x.load_seconds === undefined ||
    (object(x.load_seconds) && Object.values(x.load_seconds).every(v => num(v) && v >= 0))) &&
  (x.energy === undefined || bool(x.energy)) &&
  nullable(x.remaining, str) &&
  nullable(x.reading_age, num) &&
  nullable(x.source, str) &&
  nullable(x.tcp, bool) &&
  bool(x.power) &&
  bool(x.timer) &&
  bool(x.schedules) &&
  bool(x.auto_shutdown) &&
  nullable(x.auto_seconds, num) &&
  nullable(x.schedule_summary, summary);
const event = (x: unknown): x is SwitchEvent =>
  object(x) &&
  str(x.name) &&
  uid(x.device_id) &&
  str(x.action) &&
  str(x.result) &&
  num(x.at) &&
  nullable(x.cause, str) &&
  nullable(x.seconds, num);
const alert = (x: unknown): x is Alert => event(x) && 'id' in x && num(x.id);
const logEvent = (x: unknown): x is LogEvent => event(x) && 'id' in x && str(x.id) && 'place' in x && str(x.place);
export const snapshot = (x: unknown): Snapshot =>
  decode(
    x,
    object(x) && str(x.discovery) && bool(x.storage_error) && array(x.devices, device) && array(x.alerts, alert),
  );
export const history = (x: unknown): Log => decode(x, object(x) && bool(x.shared) && array(x.events, logEvent));
const isTime = (x: unknown): x is string => str(x) && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(x);
const timestamp = (x: unknown): x is string => str(x) && Number.isFinite(Date.parse(x));
const slot = (x: unknown): x is Slot =>
  object(x) &&
  str(x.id) &&
  /^\d+$/.test(x.id) &&
  isTime(x.start) &&
  isTime(x.end) &&
  array(x.days, num) &&
  x.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) &&
  bool(x.enabled) &&
  bool(x.editable) &&
  (x.days.length ? x.start_at === null && x.end_at === null : timestamp(x.start_at) && timestamp(x.end_at));
export const plan = (x: unknown): Plan =>
  decode(
    x,
    object(x) && array(x.items, slot) && str(x.revision) && /^[a-f0-9]{24}$/.test(x.revision) && num(x.read_at),
  );
export const result = (x: unknown): Result => decode(x, object(x) && str(x.result) && optionalOutcome(x.outcome));
export const setting = (x: unknown): { seconds: number | null; result?: string; outcome?: CommandOutcome } =>
  decode(
    x,
    object(x) && nullable(x.seconds, num) && (x.result === undefined || str(x.result)) && optionalOutcome(x.outcome),
  );
const errors: Record<string, string> = {
  offline: 'המכשיר אינו זמין כרגע.',
  busy: 'המכשיר מטפל בפעולה אחרת.',
  token: 'הדגם דורש מפתח Switcher לשליחת פקודות.',
  unsupported: 'הפעולה אינה זמינה בדגם הזה.',
  schedule_read: 'קריאת התזמונים מהמתג נכשלה.',
  schedule_changed: 'רשימת התזמונים השתנתה. יש לרענן אותה.',
  schedule_duplicate: 'תזמון עם הימים והשעות האלה כבר קיים.',
  schedule_clock_gap: 'השעה אינה קיימת ביום מעבר השעון.',
  state_read: 'קריאת מצב מהמכשיר נכשלה.',
  storage_unavailable: 'האחסון אינו זמין. הפעולה לא נשלחה.',
  auto_shutdown_read: 'קריאת זמן הכיבוי מהשקע נכשלה.',
  auto_shutdown_changed: 'זמן הכיבוי השתנה בשקע. יש לרענן לפני שמירה.',
};
export const results: Record<string, string> = {
  verified: 'הפעולה אומתה מול המכשיר.',
  failed: 'השליחה נדחתה או נכשלה לפני שהמכשיר קיבל אותה.',
  pending: 'האימות עדיין בתהליך.',
  unverified: 'התוצאה טרם אומתה. בדקו את מצב המכשיר לפני ניסיון נוסף.',
};
export const labels: Record<string, string> = {
  on: 'הפעלה',
  off: 'כיבוי',
  timer: 'הפעלה עם טיימר',
  schedule_add: 'הוספת תזמון',
  schedule_delete: 'מחיקת תזמון',
  schedule_enable: 'הפעלת תזמון',
  schedule_disable: 'השבתת תזמון',
  schedule_edit: 'עריכת תזמון',
  auto_shutdown_set: 'הגדרת כיבוי אוטומטי בשקע',
  auto_shutdown_disable: 'ביטול כיבוי אוטומטי בשקע',
};
export const mount = appMount('switcher');
export const api = deviceClient(
  mount + '/api/',
  { 'X-Switcher-Client': 'web' },
  { error: code => errors[code] ?? 'לא ניתן להשלים את הפעולה. בדקו את הערכים ואת מצב החיבור.', timeout: 16000 },
);
export function connect(receive: (data: string) => void, failure: () => void) {
  const events = new EventSource(mount + '/api/events');
  events.onmessage = event => receive(event.data);
  events.onerror = failure;
  return () => {
    events.onmessage = events.onerror = null;
    events.close();
  };
}
