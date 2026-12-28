// Shared by the browser and the local Hub relay. No browser globals or I/O.
export type NativeApp = 'lighting' | 'aircare' | 'switcher' | 'climate';
export type Target = { app: NativeApp; id: string };
export type Action = { field: string; value: boolean | number };
export type Control = Action & { label: string; selected?: boolean };
export type Range = { field: string; label: string; value: number; min: number; max: number };
export type Reading = { label: string; value: string | number; unit?: string };
export type Card = {
  name: string;
  online: boolean;
  busy: boolean;
  reading: Reading;
  details: string[];
  controls: Control[];
  ranges?: Range[];
  /** Whether the device is working now, when it says so. */
  active?: boolean | undefined;
  /** The working mode of an air conditioner, by the number that the device uses. */
  mode?: number;
};
export const nativeApp = (app: string): app is NativeApp =>
  ['lighting', 'aircare', 'switcher', 'climate'].includes(app);
export const lightingChannels = [
  ['main', 'תאורה ראשית'],
  ['ambient', 'הילה אחורית'],
] as const;
const obj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string';
const bool = (x: unknown): x is boolean => typeof x === 'boolean';
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
/** One digit after the point, as the application itself shows a temperature. */
const degrees = (x: number) => x.toFixed(1) + '°C';
const integer = (x: unknown, lo: number, hi: number): x is number =>
  num(x) && Number.isInteger(x) && x >= lo && x <= hi;
export function validTarget(app: string, id: string): app is NativeApp {
  return (
    nativeApp(app) &&
    (app === 'aircare'
      ? /^[a-f0-9]{8}$/
      : app === 'switcher'
        ? /^[A-Za-z0-9_-]{1,96}$/
        : /^[A-Za-z0-9_:-]{1,96}$/
    ).test(id)
  );
}
export const cookieNames: Record<NativeApp, string | undefined> = {
  lighting: 'yeelight_diagnostics',
  aircare: 'homehub_aircare',
  switcher: undefined,
  climate: 'tadiran_climate_session',
};
export const clientHeader = (app: NativeApp) => `x-${app}-client`;
export function readPath(target: Target): string {
  if (!validTarget(target.app, target.id)) throw new Error('Invalid shortcut identity');
  return target.app === 'lighting'
    ? '/api/lighting/overview'
    : target.app === 'climate'
      ? '/api/overview'
      : '/api/devices' + (target.app === 'aircare' ? '?viewing=' + encodeURIComponent(target.id) : '');
}
export function commandPlan(
  target: Target,
  action: unknown,
): { path: string; method: 'POST' | 'PATCH'; body: Record<string, unknown> } {
  if (
    !validTarget(target.app, target.id) ||
    !obj(action) ||
    Object.keys(action).length !== 2 ||
    !Object.hasOwn(action, 'field') ||
    !Object.hasOwn(action, 'value')
  )
    throw new Error('Invalid shortcut command');
  const { field, value } = action;
  const id = encodeURIComponent(target.id);
  if (
    target.app === 'climate' &&
    ((field === 'power' && integer(value, 0, 1)) || (field === 'temperature' && integer(value, 16, 30)))
  )
    return { path: `/api/devices/${id}/state`, method: 'PATCH', body: { [field]: value } };
  if (target.app === 'switcher' && field === 'power' && bool(value))
    return { path: `/api/devices/${id}/power`, method: 'POST', body: { on: value } };
  if (target.app === 'aircare' && ((field === 'power' && bool(value)) || (field === 'mode' && integer(value, 0, 3))))
    return { path: `/api/devices/${id}/command`, method: 'POST', body: { field, value } };
  if (
    target.app === 'lighting' &&
    text(field) &&
    ((['main_power', 'ambient_power'].includes(field) && bool(value)) ||
      (['main_brightness', 'ambient_brightness'].includes(field) && integer(value, 1, 100)))
  )
    return { path: `/api/lighting/devices/${id}/state`, method: 'PATCH', body: { [field]: value } };
  throw new Error('Unsupported shortcut command');
}
const invalid = (): never => {
  throw new Error('Invalid shortcut observation');
};
const power = (field: string, on: boolean, prefix = ''): Control => ({
  field,
  value: !on,
  selected: on,
  label: prefix + (on ? 'כיבוי' : 'הפעלה'),
});
function selected(rows: unknown, id: string): Record<string, unknown> | null {
  if (!Array.isArray(rows) || !rows.every(row => obj(row) && text(row.id))) return invalid();
  const matches = rows.filter(row => row.id === id);
  if (matches.length > 1) return invalid();
  return matches[0] ?? null;
}
export function decodeCard(target: Target, input: unknown): Card | null {
  if (!validTarget(target.app, target.id) || !obj(input)) return invalid();
  if (target.app === 'lighting') {
    if (input.device === null) return null;
    if (
      !obj(input.device) ||
      !text(input.device.id) ||
      !text(input.name) ||
      !bool(input.online) ||
      !bool(input.pending) ||
      !obj(input.state)
    )
      return invalid();
    if (input.device.id !== target.id) return null;
    const controls: Control[] = [];
    const details: string[] = [];
    const ranges: Range[] = [];
    for (const [channel, label] of lightingChannels) {
      const on = input.state[channel + '_power'];
      const brightness = input.state[channel + '_brightness'];
      if ((on !== undefined && !bool(on)) || (brightness !== undefined && !integer(brightness, 0, 100)))
        return invalid();
      if (bool(on)) controls.push(power(channel + '_power', on, label + ' · '));
      if (on === true && integer(brightness, 0, 100)) {
        details.push(`${label}: ${brightness}%`);
        ranges.push({
          field: channel + '_brightness',
          value: Math.max(1, brightness),
          min: 1,
          max: 100,
          label: label + ' · עוצמה',
        });
      }
    }
    const lit = input.state.main_power === true || input.state.ambient_power === true;
    const brightness = input.state.main_power === true ? input.state.main_brightness : input.state.ambient_brightness;
    const reading =
      lit && integer(brightness, 0, 100)
        ? { label: 'עוצמת תאורה', value: brightness, unit: '%' }
        : { label: 'מצב תאורה', value: lit ? 'דולקת' : controls.length ? 'כבויה' : '—' };
    return {
      name: input.name,
      online: input.online,
      busy: input.pending,
      reading,
      details,
      controls,
      ranges,
      active: lit,
    };
  }
  const row = selected(input.devices, target.id);
  if (!row) return null;
  if (!text(row.name)) return invalid();
  if (target.app === 'climate') {
    if (!bool(row.online) || !obj(row.state) || !Array.isArray(row.capabilities) || !row.capabilities.every(text))
      return invalid();
    const state = row.state;
    const controls: Control[] = [];
    const active = integer(state.power, 0, 1) ? state.power === 1 : undefined;
    const details: string[] = active === false ? ['כבוי'] : [];
    if (integer(state.power, 0, 1) && row.capabilities.includes('power'))
      controls.push({
        field: 'power',
        value: state.power === 1 ? 0 : 1,
        label: state.power === 1 ? 'כיבוי' : 'הפעלה',
        selected: state.power === 1,
      });
    const reading = {
      label: 'טמפרטורת יעד',
      value: num(state.temperature) ? state.temperature : '—',
      unit: state.fahrenheit ? '°F' : '°C',
    };
    if (integer(state.temperature, 16, 30) && !state.fahrenheit && row.capabilities.includes('temperature')) {
      if (state.temperature > 16)
        controls.push({ field: 'temperature', value: state.temperature - 1, label: 'הורדת טמפרטורה' });
      if (state.temperature < 30)
        controls.push({ field: 'temperature', value: state.temperature + 1, label: 'העלאת טמפרטורה' });
    }
    // The mode and the fan of a unit that is off say what it would do, not what it does.
    if (active !== false) {
      if (integer(state.mode, 0, 4)) details.push(['אוטומטי', 'קירור', 'ייבוש', 'אוורור', 'חימום'][state.mode]!);
      if (integer(state.fan, 0, 5)) details.push(`מפוח ${state.fan || 'אוטומטי'}`);
    }
    if (num(state.room)) details.push(`בחדר ${Math.round(state.room * 10) / 10}°`);
    if (text(row.area) && row.area) details.push(row.area);
    const card = { name: row.name, online: row.online, busy: false, reading, details, controls, active };
    return integer(state.mode, 0, 4) ? { ...card, mode: state.mode } : card;
  }
  if (target.app === 'switcher') {
    if (
      !text(row.alias) ||
      !bool(row.online) ||
      !bool(row.busy) ||
      !bool(row.auth_required) ||
      !bool(row.power) ||
      !(row.state === null || text(row.state))
    )
      return invalid();
    const controls =
      row.power && !row.auth_required && (row.state === 'on' || row.state === 'off')
        ? [power('power', row.state === 'on')]
        : [];
    const state = row.state === 'on' ? 'פועל' : row.state === 'off' ? 'כבוי' : 'מצב לא ידוע';
    const watts = row.online && num(row.watts) ? row.watts : undefined;
    const reading =
      watts === undefined ? { label: 'מצב המכשיר', value: state } : { label: 'צריכת חשמל', value: watts, unit: 'W' };
    const details = watts === undefined ? [] : [state];
    if (row.online && row.state === 'on' && text(row.remaining) && row.remaining !== '00:00:00')
      details.push('נותרו ' + row.remaining);
    if (row.auth_required) details.push('נדרש מפתח Switcher');
    return {
      name: row.alias || row.name,
      online: row.online,
      busy: row.busy,
      reading,
      details,
      controls,
      active: row.state === 'on' ? true : row.state === 'off' ? false : undefined,
    };
  }
  if (!text(row.availability) || !obj(row.values) || !Array.isArray(row.controls) || !row.controls.every(text))
    return invalid();
  const controls: Control[] = [];
  const v = row.values;
  if ((v.power !== undefined && !bool(v.power)) || (v.mode !== undefined && !integer(v.mode, 0, 3))) return invalid();
  if (bool(v.power) && row.controls.includes('power')) controls.push(power('power', v.power));
  const mode = v.mode ?? row.lastMode;
  if (integer(mode, 0, 3) && row.controls.includes('mode'))
    ['אוטומטי', 'שינה', 'מועדף', 'דרגות'].forEach((label, value) =>
      controls.push({ field: 'mode', value, label, selected: mode === value }),
    );
  const reading = { label: 'חלקיקים עדינים · PM2.5', value: num(v.pm25) && v.pm25 >= 0 ? v.pm25 : '—', unit: 'µg/m³' };
  const details = v.power === false ? ['כבוי'] : [];
  if (num(v.temperature)) details.push(degrees(v.temperature));
  if (num(v.humidity)) details.push(`${v.humidity}% לחות`);
  if (num(v.filterRemaining)) details.push(`${v.filterRemaining}% מסנן`);
  return {
    name: row.name,
    online: row.availability === 'online',
    busy: false,
    reading,
    details,
    controls,
    active: v.power,
  };
}
export function commandVerified(input: unknown): boolean {
  if (!obj(input)) return invalid();
  if (input.outcome !== undefined) {
    if (
      !obj(input.outcome) ||
      !text(input.outcome.state) ||
      !['accepted', 'sent', 'acknowledged', 'verified', 'partial', 'uncertain', 'rejected'].includes(
        input.outcome.state,
      ) ||
      !text(input.outcome.code) ||
      !bool(input.outcome.retryable) ||
      (input.outcome.retryable && input.outcome.state !== 'rejected')
    )
      return invalid();
    return input.outcome.state === 'verified';
  }
  if (!text(input.status) && !text(input.result)) return invalid();
  return (input.status ?? input.result) === 'verified';
}
