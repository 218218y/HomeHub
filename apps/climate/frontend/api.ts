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
} from '../../../shared/ui/react/device-client';
import type { CommandOutcome, Decoder } from '../../../shared/ui/react/device-client';

export type Action = Record<string, number>;
export type Device = {
  id: string;
  name: string;
  area: string;
  favorite: boolean;
  online: boolean;
  ip: string;
  version: number;
  firmware: string;
  last_seen: number | null;
  capabilities: string[];
  /** When the service turns it off, or null when no timer runs. */
  off_at: number | null;
  /** The last timer did not turn it off. */
  timer_failed: boolean;
  /** Minutes until it is turned off, each time it is turned on. Zero is never. */
  auto_off: number;
  state: Record<string, number | string | boolean | undefined>;
};
export type Rule = {
  name: string;
  devices: string[];
  action: Action;
  kind: 'weekly' | 'once' | 'range';
  time: string | null;
  end: string | null;
  at: string | null;
  days: number[];
  enabled: boolean;
  paused_until: string | null;
};
export type Schedule = Rule & {
  editVersion?: string;
  id: string;
  next: number | null;
  next_action: Action | null;
  skipping: boolean;
  source?: 'local' | 'shared' | 'pending' | 'conflict';
};
export type Group = { id: string; name: string; actions: Record<string, Action>; revision?: string };
export const layouts = ['cards', 'list'] as const;
export const sizes = ['normal', 'small', 'large'] as const;
export const sorts = ['manual', 'area', 'favorite'] as const;
export type Display = {
  theme: 'system' | 'dark' | 'light';
  layout: (typeof layouts)[number];
  size: (typeof sizes)[number];
  sort: (typeof sorts)[number];
  order: string[];
  network: string | null;
};
export type Health = {
  running: boolean;
  components: Record<string, { state: string; last_progress?: number | null; failures?: number }>;
};
export type Overview = {
  devices: Device[];
  schedules: Schedule[];
  groups: Group[];
  display: Display;
  /** The lengths, in minutes, that the timer offers in one press. */
  timers: number[];
  discovery: { count: number; time: number } | null;
  health: Health | null;
  history: Receipt[];
};
export type Result = { device: string; status: string; outcome?: CommandOutcome };
export type Receipt = Result & { id: string; schedule?: string; name: string; time: number; action: Action };
export type Diagnostic = {
  version: string;
  timezone: string;
  online: number;
  networks: { name: string; ip: string; broadcast: string }[];
};

export const mount = appMount('climate');

// Every reply is read through a decoder; there is no untyped path.
export const api = deviceClient(
  mount + '/api',
  { 'X-Climate-Client': 'web' },
  {
    timeout: 45_000,
    fallback: status =>
      status === 403 && mount
        ? 'הפעולה אינה מורשית דרך האתר.'
        : status === 401
          ? 'ההרשאה פגה. חזרו לדף הבית והתחברו מחדש.'
          : 'הפעולה לא הושלמה. בדקו את הנתונים ונסו שוב.',
  },
);

const action = (x: unknown): x is Action => object(x) && Object.values(x).every(num);
const reading = (x: unknown) => num(x) || str(x) || bool(x);
const device = (x: unknown): x is Device =>
  object(x) &&
  str(x.id) &&
  str(x.name) &&
  str(x.area) &&
  bool(x.favorite) &&
  bool(x.online) &&
  str(x.ip) &&
  num(x.version) &&
  str(x.firmware) &&
  nullable(x.last_seen, num) &&
  array(x.capabilities, str) &&
  (x.off_at === null || num(x.off_at)) &&
  bool(x.timer_failed) &&
  num(x.auto_off) &&
  object(x.state) &&
  Object.values(x.state).every(reading);
const schedule = (x: unknown): x is Schedule =>
  object(x) &&
  str(x.id) &&
  str(x.name) &&
  array(x.devices, str) &&
  action(x.action) &&
  ['weekly', 'once', 'range'].some(kind => kind === x.kind) &&
  nullable(x.time, str) &&
  nullable(x.end, str) &&
  nullable(x.at, str) &&
  array(x.days, num) &&
  bool(x.enabled) &&
  nullable(x.paused_until, str) &&
  nullable(x.next, num) &&
  nullable(x.next_action, action) &&
  bool(x.skipping);
const group = (x: unknown): x is Group =>
  object(x) &&
  str(x.id) &&
  str(x.name) &&
  object(x.actions) &&
  Object.values(x.actions).every(action) &&
  (x.revision === undefined || str(x.revision));
const receipt = (x: unknown): x is Receipt =>
  object(x) &&
  str(x.id) &&
  str(x.device) &&
  str(x.status) &&
  str(x.name) &&
  num(x.time) &&
  action(x.action) &&
  (x.schedule === undefined || str(x.schedule));
const health = (x: unknown): x is Health =>
  object(x) &&
  bool(x.running) &&
  object(x.components) &&
  Object.values(x.components).every(
    item =>
      object(item) &&
      str(item.state) &&
      (item.last_progress === undefined || nullable(item.last_progress, num)) &&
      (item.failures === undefined || num(item.failures)),
  );
const display = (x: unknown): x is Display =>
  object(x) &&
  ['system', 'dark', 'light'].some(theme => theme === x.theme) &&
  layouts.some(layout => layout === x.layout) &&
  sizes.some(size => size === x.size) &&
  sorts.some(sort => sort === x.sort) &&
  array(x.order, str) &&
  nullable(x.network, str);
export const decodeOverview = (x: unknown): Overview =>
  decode(
    x,
    object(x) &&
      array(x.devices, device) &&
      array(x.schedules, schedule) &&
      array(x.groups, group) &&
      display(x.display) &&
      array(x.timers, num) &&
      array(x.history, receipt) &&
      nullable(x.health, health) &&
      (x.discovery === null || (object(x.discovery) && num(x.discovery.count) && num(x.discovery.time))),
  );

const commandStatuses = [
  'verified',
  'unverified',
  'unknown',
  'clean_reverted',
  'offline',
  'busy',
  'unsupported',
  'canceled',
  'superseded',
  'failed',
];
const result = (x: unknown): x is Result => {
  if (!object(x) || !str(x.device) || !str(x.status) || !commandStatuses.includes(x.status)) return false;
  const outcome = x.outcome;
  if (!optionalOutcome(outcome)) return false;
  return (
    outcome === undefined || (outcome.code === x.status && (outcome.state === 'verified') === (x.status === 'verified'))
  );
};
export const unreported = (device: string): Result => ({
  device,
  status: 'unknown',
  outcome: { state: 'uncertain', code: 'unknown', retryable: false },
});
export const decodeResult =
  (device: string): Decoder<Result> =>
  x =>
    decode(x, result(x) && x.device === device);
// One row per requested device, in the order it was requested. A device the
// reply does not mention has an unknown result, never an implied success.
export const decodeResults =
  (requested: readonly string[]): Decoder<Result[]> =>
  x => {
    const rows = decode<Result[]>(x, array(x, result));
    const reported = new Map(rows.map(row => [row.device, row]));
    decode(x, reported.size === rows.length && rows.every(row => requested.includes(row.device)));
    return requested.map(device => reported.get(device) ?? unreported(device));
  };
export const decodeScan = (x: unknown): { count: number } => decode(x, object(x) && num(x.count));
export const decodeDiagnostic = (x: unknown): Diagnostic =>
  decode(
    x,
    object(x) &&
      str(x.version) &&
      str(x.timezone) &&
      num(x.online) &&
      array(
        x.networks,
        (n: unknown): n is Diagnostic['networks'][number] => object(n) && str(n.name) && str(n.ip) && str(n.broadcast),
      ),
  );

export const modes = ['אוטומטי', 'קירור', 'ייבוש', 'אוורור', 'חימום'];
export const fans = ['אוטומטי', '1', '2', '3', '4', '5'];
export const horizontalSwing = ['ברירת מחדל', 'תנועה מלאה', 'שמאל קיצוני', 'שמאל', 'מרכז', 'ימין', 'ימין קיצוני'];
export const verticalSwing = [
  'ברירת מחדל',
  'תנועה מלאה',
  'עליון',
  'עליון־אמצעי',
  'מרכז',
  'תחתון־אמצעי',
  'תחתון',
  'תנועה עליונה',
  'תנועה מרכזית־עליונה',
  'תנועה מרכזית',
  'תנועה מרכזית־תחתונה',
  'תנועה תחתונה',
];
export const operatingOptions = {
  turbo: 'טורבו',
  quiet: 'מצב שקט',
  sleep: 'מצב שינה',
  display: 'תצוגה',
  energy: 'חיסכון',
  xfan: 'X-Fan',
  health: 'מצב בריאות',
  air: 'אוויר',
  ifeel: 'I-Feel',
} as const satisfies Partial<Record<keyof typeof settingHints, string>>;
/** What a setting does, in the words of its explanation. */
export const settingHints = {
  health: 'מפעיל מיינן אוויר, ביחידה שיש בה רכיב כזה. אינו משנה את הטמפרטורה.',
  sleep: 'משנה מעט ובהדרגה את הטמפרטורה במשך הלילה: בקירור מעלה אותה, ובחימום מוריד אותה.',
  display: 'מדליק או מכבה את התצוגה המוארת שעל היחידה.',
  energy: 'מצמצם את צריכת החשמל. ההגעה לטמפרטורה שנבחרה עשויה להיות איטית יותר.',
  xfan: 'אחרי כיבוי מקירור או מייבוש, המפוח ממשיך כמה דקות ומייבש את פנים היחידה. כך פוחתים הריח והעובש.',
  air: 'מכניס אוויר צח מבחוץ. פועל רק ביחידה שיש לה פתח כזה.',
  ifeel: 'המזגן פועל לפי הטמפרטורה שמודד השלט, במקום לפי החיישן שביחידה. השלט צריך להיות בחדר.',
  lock: 'נעילת ילדים: מונעת שינוי בטעות בכפתורים של המזגן.',
  quiet: 'מחליש את המפוח כדי להפחית רעש. הקירור והחימום איטיים יותר.',
  turbo: 'מפוח בעוצמה מרבית, כדי להגיע מהר לטמפרטורה שנבחרה. רועש יותר.',
  fan: 'המזגן בוחר בעצמו את מהירות המפוח.',
} as const;
/** In the order of `modes`. */
export const modeHints = [
  'המזגן בוחר בעצמו בין קירור, חימום ואוורור, לפי הטמפרטורה בחדר.',
  'מקרר עד לטמפרטורה שנבחרה.',
  'מוציא לחות מהאוויר בקירור עדין. מתאים ליום לח שאינו חם.',
  'מזרים אוויר בלי לקרר ובלי לחמם.',
  'מחמם עד לטמפרטורה שנבחרה.',
];
export const status: Record<string, string> & { verified: string } = {
  verified: 'בוצע ואומת',
  unverified: 'הפקודה לא אומתה',
  offline: 'המזגן לא זמין',
  clean_reverted: 'הבקר איפס את פקודת הניקוי העצמי. הפעלת המחזור לא אומתה.',
  unsupported: 'הפעולה אינה נתמכת',
  sending: 'שולח פקודה',
  missed: 'המועד הוחמץ',
  unknown: 'התוצאה לא ידועה',
  canceled: 'בוטל',
  conflict: 'בוטל עקב התנגשות',
  skipped: 'דולג',
  superseded: 'הוחלף בפקודה חדשה יותר',
  busy: 'המזגן עסוק בפקודה אחרת',
  failed: 'המזגן דחה את הפקודה',
};

export function clock(stamp: number, date = false) {
  return new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(date ? { day: 'numeric', month: 'short' } : {}),
  }).format(stamp * 1000);
}
export function actionLabel(action?: Action | null) {
  if (!action) return '';
  if (action.power === 0) return 'כיבוי';
  return [
    'הפעלה',
    action.mode !== undefined && modes[action.mode],
    action.temperature !== undefined && `${action.temperature}°`,
    action.fan !== undefined && `מפוח ${fans[action.fan]}`,
    action.vertical !== undefined && `תריס אנכי: ${verticalSwing[action.vertical]}`,
    action.horizontal !== undefined && `תריס אופקי: ${horizontalSwing[action.horizontal]}`,
    ...Object.entries(operatingOptions)
      .filter(([key]) => action[key] !== undefined)
      .map(([key, label]) => `${label}: ${action[key] ? 'פעיל' : 'כבוי'}`),
  ]
    .filter(Boolean)
    .join(' · ');
}
export function wallInput(date: Date) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  return parts.replace(' ', 'T');
}
