import { weekOrder, weekdayNames } from '../../shared/ui/react/week.ts';
export const names = {
  camera: 'מצלמות',
  climate: 'מזגנים',
  lighting: 'תאורה',
  aircare: 'מטהרי אוויר',
  switcher: 'מתגים',
  dreame: 'שואבים',
};
export type App = keyof typeof names;
export type Row = {
  id: string;
  device: string;
  title: string;
  time: string;
  repeat: string;
  state: string;
  next: number | null;
};
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid record');
  return value as Record<string, unknown>;
}
export function list(value: unknown) {
  if (!Array.isArray(value)) throw Error('Invalid list');
  return value.map(record);
}
function label(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw Error('Missing label');
  return v;
}
function clock(v: unknown) {
  const s = label(v);
  if (!/^([01]\d|2[0-3]):[0-5]\d(:00)?$/.test(s)) throw Error('Invalid time');
  return s.slice(0, 5);
}
function days(app: App, v: unknown) {
  if (app === 'aircare' || app === 'camera') {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 127) throw Error('Invalid mask');
    return weekOrder.filter(day => v & (1 << ((day + 1) % 7)));
  }
  if (!Array.isArray(v)) throw Error('Invalid days');
  if (app === 'dreame') {
    if (v.length !== 7 || v.some(x => typeof x !== 'boolean')) throw Error('Invalid days');
    return weekOrder.filter(day => v[day]);
  }
  if (v.some(x => !weekOrder.includes(x))) throw Error('Invalid weekday');
  return weekOrder.filter(day => v.includes(day));
}
const local = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  hour: '2-digit',
  minute: '2-digit',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hourCycle: 'h23',
});
export function displayTime(ms: number) {
  return local.format(ms);
}
export function catalog(app: App, raw: unknown, device = '', name = ''): Row[] {
  if (app === 'camera')
    return list(record(raw).schedules).map(r => {
      const device = label(r.device),
        time = clock(r.time);
      return {
        id: device + '-' + time,
        device,
        time,
        title: label(r.name),
        state: r.conflict ? 'שינויים מתנגשים' : r.pending ? 'ממתין לסנכרון' : 'משותף לבית',
        repeat:
          (r.setting === 'humanTracking' ? 'מעקב אדם' : 'מעקב תנועה') +
          ' · ' +
          (r.on ? 'הפעלה' : 'כיבוי') +
          ' · ' +
          (r.days === 127
            ? 'כל יום'
            : days(app, r.days)
                .map(d => weekdayNames[d])
                .join(' ')),
        next: null,
      };
    });
  const air = app === 'aircare',
    robot = app === 'dreame',
    sw = app === 'switcher';
  const data = air || robot || sw ? record(raw) : {};
  if (robot && data.supported !== true) throw Error('Unsupported');
  const items = list(air ? data.schedules : robot || sw ? data.items : raw);
  const seen = new Set<string>();
  return items.map(row => {
    const id = typeof row.id === 'number' && Number.isSafeInteger(row.id) ? String(row.id) : label(row.id);
    if (seen.has(id)) throw Error('Duplicate identity');
    seen.add(id);
    const value = air ? (row.value ?? row.rejectedValue) : row;
    if (air && value == null && (row.pending || row.conflict))
      return {
        id,
        device: '',
        title: 'מחיקת תזמון',
        state: row.conflict ? 'נדרש בירור' : 'ממתין לסנכרון',
        repeat: '',
        time: '—',
        next: null,
      };
    const item = record(value);
    if (typeof item.enabled !== 'boolean') throw Error('Invalid state');
    const status = air
      ? row.conflict
        ? 'conflict'
        : row.pending
          ? 'pending'
          : !data.fresh
            ? 'stale'
            : 'shared'
      : row.source;
    const state =
      status === 'conflict'
        ? 'שינויים מתנגשים'
        : status === 'pending'
          ? 'ממתין לסנכרון'
          : status === 'stale'
            ? 'סנכרון לא עדכני'
            : !item.enabled
              ? 'מושבת'
              : item.skipping
                ? 'דילוג חד־פעמי'
                : item.paused_until && Date.parse(String(item.paused_until)) > Date.now()
                  ? 'מושהה'
                  : sw || robot
                    ? 'במכשיר'
                    : status === 'shared'
                      ? 'משותף לבית'
                      : status === 'local'
                        ? 'במחשב'
                        : 'פעיל';
    const title = robot || sw ? label(name) : label(item.name);
    const once = (air && item.date) || item.kind === 'once' || (sw && item.start_at) || (robot && !item.weekly);
    const selected = once ? [] : days(app, item.days);
    if (!once && !selected.length) throw Error('Empty week');
    let repeat = once ? 'חד־פעמי' : selected.length === 7 ? 'כל יום' : selected.map(d => weekdayNames[d]).join(' · ');
    let time: string;
    if (air) {
      if (item.date) repeat += ' · ' + label(item.date);
      const m = item.minute;
      if (typeof m !== 'number' || !Number.isInteger(m) || m < 0 || m > 1439) throw Error('Invalid minute');
      time = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
      repeat += item.power ? ' · הדלקה' : ' · כיבוי';
    } else if (once && !robot) {
      const at = label(sw ? item.start_at : item.at);
      const [date, hour] = /(Z|[+-]\d\d:\d\d)$/.test(at) ? displayTime(Date.parse(at)).split(', ') : at.split('T');
      repeat += ' · ' + date;
      time = clock(hour);
    } else time = clock(sw ? item.start : item.time);
    if (item.end) time += '–' + clock(item.end);
    const next =
      typeof item.next === 'number' && item.enabled && Number.isFinite(item.next) && item.next > 0 && item.next < 1e11
        ? item.next * 1000
        : null;
    return { id, device: air ? label(item.device) : device, title, time, repeat, state, next };
  });
}
