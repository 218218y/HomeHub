import {
  appMount,
  applicationSocket,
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

export type Action = Partial<
  Record<'main_power' | 'main_night' | 'ambient_power', boolean> &
    Record<
      | 'main_brightness'
      | 'main_kelvin'
      | 'ambient_brightness'
      | 'ambient_kelvin'
      | 'ambient_rgb'
      | 'ambient_hue'
      | 'ambient_saturation'
      | 'transition_ms',
      number
    >
>;
export type LampState = Action & { ambient_mode?: number; power?: boolean };
export type Profile = { id: string; name: string; icon: string; favorite: boolean; action: Action };
export type Rule = {
  name: string;
  kind: 'once' | 'weekly' | 'range';
  action: Action | null;
  profile: string | null;
  time: string | null;
  end: string | null;
  at: string | null;
  days: number[];
  enabled: boolean;
  paused_until: string | null;
};
export type Schedule = Rule & {
  id: string;
  next: number | null;
  skipping: boolean;
  source?: 'local' | 'shared' | 'pending' | 'conflict';
};
type Device = { id: string; model: string; firmware: string; ip: string; commands: string[] };
type History = { id: string; name: string; time: number; status: string; schedule?: string };
export type Overview = {
  name: string;
  online: boolean;
  pending: boolean;
  seen: number | null;
  state: LampState;
  device: Device | null;
  profiles: Profile[];
  schedules: Schedule[];
  history: History[];
  active_profile: string | null;
  health: { components: Record<string, { state: string }> };
};
export type Result = {
  status: string;
  token?: string;
  state?: LampState;
  unverified_fields?: string[];
  outcome?: CommandOutcome;
};
export type Timer = { timers: { delay: number }[]; verified: boolean; outcome?: CommandOutcome };
const fields = [
  'main_brightness',
  'main_kelvin',
  'ambient_brightness',
  'ambient_kelvin',
  'ambient_rgb',
  'ambient_hue',
  'ambient_saturation',
  'transition_ms',
  'ambient_mode',
] as const;
function lamp(value: unknown): value is LampState {
  return (
    object(value) &&
    fields.every(key => value[key] === undefined || num(value[key])) &&
    ['main_power', 'main_night', 'ambient_power', 'power'].every(key => value[key] === undefined || bool(value[key]))
  );
}
const device = (x: unknown): x is Device =>
  object(x) && str(x.id) && str(x.ip) && str(x.model) && str(x.firmware) && array(x.commands, str);
const profile = (x: unknown): x is Profile =>
  object(x) && str(x.id) && str(x.name) && str(x.icon) && bool(x.favorite) && lamp(x.action);
const schedule = (x: unknown): x is Schedule =>
  object(x) &&
  str(x.id) &&
  str(x.name) &&
  ['once', 'weekly', 'range'].some(kind => kind === x.kind) &&
  nullable(x.action, lamp) &&
  nullable(x.profile, str) &&
  nullable(x.at, str) &&
  nullable(x.time, str) &&
  nullable(x.end, str) &&
  nullable(x.paused_until, str) &&
  array(x.days, num) &&
  x.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6) &&
  bool(x.enabled) &&
  bool(x.skipping) &&
  nullable(x.next, num);
const history = (x: unknown): x is History =>
  object(x) &&
  str(x.id) &&
  str(x.name) &&
  num(x.time) &&
  str(x.status) &&
  (x.schedule === undefined || str(x.schedule));
export const overview = (x: unknown): Overview =>
  decode(
    x,
    object(x) &&
      str(x.name) &&
      bool(x.online) &&
      bool(x.pending) &&
      nullable(x.seen, num) &&
      nullable(x.device, device) &&
      lamp(x.state) &&
      array(x.profiles, profile) &&
      array(x.schedules, schedule) &&
      array(x.history, history) &&
      nullable(x.active_profile, str) &&
      object(x.health) &&
      object(x.health.components) &&
      Object.values(x.health.components).every(component => object(component) && str(component.state)),
  );
export const result = (x: unknown): Result =>
  decode(
    x,
    object(x) &&
      str(x.status) &&
      (x.token === undefined || str(x.token)) &&
      (x.state === undefined || lamp(x.state)) &&
      (x.unverified_fields === undefined || array(x.unverified_fields, str)) &&
      optionalOutcome(x.outcome),
  );
export const timer = (x: unknown): Timer =>
  decode(
    x,
    object(x) &&
      bool(x.verified) &&
      Array.isArray(x.timers) &&
      x.timers.every(timer => object(timer) && num(timer.delay) && timer.delay >= 0) &&
      optionalOutcome(x.outcome),
  );
export const mount = appMount('lighting');
let refresh: Promise<void> | undefined;
function renew() {
  return (refresh ??= fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    .then(response => {
      if (!response.ok) throw new Error('שירות התאורה אינו זמין');
    })
    .finally(() => {
      refresh = undefined;
    }));
}
export const api = deviceClient(mount + '/api/lighting', { 'X-Lighting-Client': 'web' }, { renew });
export function connect(message: (data: string) => void, failure: () => void) {
  const stop = new AbortController();
  let received = false;
  let socket: WebSocket | undefined;
  void renew()
    .then(() => {
      if (stop.signal.aborted) return;
      socket = applicationSocket(mount + '/api/events');
      socket.onmessage = event => {
        if (stop.signal.aborted || !str(event.data)) return;
        received = true;
        message(event.data);
      };
      socket.onclose = socket.onerror = () => {
        if (!stop.signal.aborted) failure();
      };
      void api('/overview', overview, 'GET', undefined, stop.signal)
        .then(snapshot => {
          if (!stop.signal.aborted && !received) message(JSON.stringify(snapshot));
        })
        .catch(() => {
          /* The stream also delivers a full snapshot. */
        });
    })
    .catch(() => {
      if (!stop.signal.aborted) failure();
    });
  return () => {
    stop.abort();
    socket?.close();
  };
}

export const on: Action = { main_power: true, ambient_power: true };
export const off: Action = { main_power: false, ambient_power: false };
export const actions: Record<string, Action> = {
  on,
  off,
  main: { ...off, main_power: true },
  ambient: { ...off, ambient_power: true },
  'main-off': { main_power: false },
  'ambient-off': { ambient_power: false },
};
export const status: Record<string, string> = {
  verified: 'מצב התאורה אומת',
  partial: 'רק חלק מהמצב המבוקש אומת',
  unverified: 'מצב התאורה טרם אומת',
  channel_off: 'יש להדליק את הערוץ לפני שינוי ההגדרות',
  busy: 'מגבלת הפקודות של המנורה',
  offline: 'אין חיבור למנורה',
  unsupported: 'המנורה לא תומכת בפעולה',
  canceled: 'הפעולה בוטלה',
  sending: 'בביצוע',
  missed: 'המועד הוחמץ',
  conflict: 'תזמון סותר',
  superseded: 'הוחלף בפעולה חדשה',
  skipped: 'דולג',
  unknown: 'התוצאה לא אומתה לאחר אתחול',
  accepted: 'ההתקן אישר את השמירה',
};
export const clock = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  dateStyle: 'short',
  timeStyle: 'short',
});
export const hex = (value = 1) => '#' + value.toString(16).padStart(6, '0');
export const colorNumber = (color: string) => Math.max(1, parseInt(color.slice(1), 16));
export const weekdays = ['ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'שבת', 'א׳'];
