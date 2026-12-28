// What a lamp shows for the values that it reports: colours, names and the action of a profile. No browser globals.
import type { Action, LampState } from './contracts.ts';

const on: Action = { main_power: true, ambient_power: true };
const off: Action = { main_power: false, ambient_power: false };
export const actions: Record<string, Action> = {
  on,
  off,
  main: { ...off, main_power: true },
  ambient: { ...off, ambient_power: true },
  'main-off': { main_power: false },
  'ambient-off': { ambient_power: false },
};

export const warmest = 2700;
export const coolest = 6500;

type Rgb = [number, number, number];
const channels = (color: number): Rgb => [(color >> 16) & 255, (color >> 8) & 255, color & 255];
const packed = ([r, g, b]: Rgb) => (r << 16) | (g << 8) | b;
const css = (color: number) => '#' + color.toString(16).padStart(6, '0');

/** The white of a lamp as a screen can show it, from warm to cool. */
const whites: [number, number][] = [
  [2700, 0xffb469],
  [3500, 0xffd2a1],
  [4500, 0xffeeda],
  [5000, 0xfffaf2],
  [5600, 0xf1f4ff],
  [6500, 0xd5e4ff],
];

export function kelvinColor(kelvin: number): number {
  const at = whites.findIndex(([value]) => value >= kelvin);
  const [high, cool] = whites[at] ?? whites.at(-1)!;
  const [low, warm] = whites[at - 1] ?? [high, cool];
  const part = high === low ? 0 : (kelvin - low) / (high - low);
  const end = channels(cool);
  return packed(channels(warm).map((value, index) => Math.round(value + (end[index]! - value) * part)) as Rgb);
}

/** The colour of a hue in full light. */
export function toneColor(hue: number, saturation: number): number {
  const part = (offset: number) => {
    const k = (offset + hue / 60) % 6;
    return Math.round(255 * (1 - (saturation / 100) * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return packed([part(5), part(3), part(1)]);
}

/** The value that a slider takes from a press at a place on it. Its thumb stays inside, so the ends are half a thumb in. */
export function valueAt(
  at: number,
  width: number,
  thumb: number,
  { min, max, step }: { min: number; max: number; step: number },
): number {
  const part = Math.min(1, Math.max(0, (at - thumb / 2) / (width - thumb)));
  return min + Math.round((part * (max - min)) / step) * step;
}

export function colorTone(color: number): { hue: number; saturation: number } {
  const [r, g, b] = channels(color);
  const most = Math.max(r, g, b);
  const range = most - Math.min(r, g, b);
  if (!range) return { hue: 0, saturation: 0 };
  const sixth = most === r ? (g - b) / range : most === g ? 2 + (b - r) / range : 4 + (r - g) / range;
  return { hue: Math.round(sixth * 60 + 360) % 360, saturation: Math.round((range / most) * 100) };
}

/** A lamp names the kind of its halo; a saved action holds only the values of one kind. */
export function haloKind(light: LampState): 'rgb' | 'white' | 'tone' {
  if (light.ambient_mode === 1) return 'rgb';
  if (light.ambient_mode === 2) return 'white';
  if (light.ambient_mode === 3) return 'tone';
  if (light.ambient_rgb !== undefined) return 'rgb';
  if (light.ambient_hue !== undefined) return 'tone';
  return light.ambient_kelvin === undefined ? 'rgb' : 'white';
}

export const usualHalo = 0xe6a040;

export function haloColor(light: LampState): number {
  const kind = haloKind(light);
  if (kind === 'white') return kelvinColor(light.ambient_kelvin ?? 4000);
  if (kind === 'tone') return toneColor(light.ambient_hue ?? 30, light.ambient_saturation ?? 65);
  return light.ambient_rgb ?? usualHalo;
}

/** The night light of the lamp is its warmest white. */
export const mainColor = (light: LampState) => kelvinColor(light.main_night ? warmest : (light.main_kelvin ?? 3800));

/** The light with a change in it. A new colour of the halo replaces the kind of colour that was there. */
export function changedLight(light: LampState, change: Action): LampState {
  const mode =
    change.ambient_rgb !== undefined
      ? 1
      : change.ambient_kelvin !== undefined
        ? 2
        : change.ambient_hue !== undefined
          ? 3
          : undefined;
  return { ...light, ...change, ...(mode && { ambient_mode: mode }) };
}

/** A deeper shade of a light, for a bar that stands on a surface in the colour of that same light. */
export function barColor(color: number): number {
  const { hue, saturation } = colorTone(color);
  return packed(
    channels(toneColor(hue, saturation + (100 - saturation) * 0.34)).map(part => Math.round(part * 0.95)) as Rgb,
  );
}

/** Low light is still seen as light, so its picture never fades to nothing. */
const level = (on: boolean | undefined, brightness = 60) => (on ? 0.5 + brightness / 200 : 0);

/** The values from which app.css draws the light of a lamp. */
export const lightStyle = (light: LampState) => ({
  '--lamp-main': css(mainColor(light)),
  '--lamp-main-level': level(light.main_power, light.main_night ? 1 : light.main_brightness),
  '--lamp-main-bar': css(barColor(mainColor(light))),
  '--lamp-halo-bar': css(barColor(haloColor(light))),
  '--lamp-halo': css(haloColor(light)),
  '--lamp-halo-level': level(light.ambient_power, light.ambient_brightness),
});

export const whiteName = (kelvin: number) => (kelvin < 3300 ? 'לבן חם' : kelvin < 4700 ? 'לבן טבעי' : 'לבן קר');

const hues: [number, string][] = [
  [15, 'אדום'],
  [45, 'כתום'],
  [70, 'צהוב'],
  [165, 'ירוק'],
  [200, 'טורקיז'],
  [255, 'כחול'],
  [290, 'סגול'],
  [345, 'ורוד'],
];
export function colorName(color: number): string {
  const { hue, saturation } = colorTone(color);
  return saturation < 12 ? 'לבן' : (hues.find(([end]) => hue < end)?.[1] ?? 'אדום');
}

export function mainSummary(light: LampState): string {
  if (light.main_power === undefined) return 'מצב לא ידוע';
  if (!light.main_power) return 'כבויה';
  const white = light.main_kelvin === undefined ? undefined : whiteName(light.main_kelvin);
  return light.main_night ? 'תאורת לילה' : (white ?? 'דולקת');
}

export function haloSummary(light: LampState): string {
  if (light.ambient_power === undefined) return 'מצב לא ידוע';
  if (!light.ambient_power) return 'כבויה';
  return haloKind(light) === 'white' ? whiteName(light.ambient_kelvin ?? 4000) : colorName(haloColor(light));
}

/** Both lights in one line, for a profile or for the whole lamp. */
export function lightSummary(light: LampState): string {
  const part = (name: string, on: boolean | undefined, brightness: number | undefined) =>
    on ? [name + (brightness === undefined ? '' : ' ' + brightness + '%')] : [];
  const parts = [
    ...part('ראשית', light.main_power, light.main_brightness),
    ...part('הילה', light.ambient_power, light.ambient_brightness),
  ];
  if (parts.length) return parts.join(' · ');
  return light.main_power === undefined && light.ambient_power === undefined ? 'מצב לא ידוע' : 'כבויה';
}

/** What an editor shows for a value that the profile or the lamp does not name. */
export const usualLight = {
  main_brightness: 50,
  main_kelvin: 3800,
  ambient_brightness: 35,
  ambient_kelvin: 4000,
  ambient_hue: 30,
  ambient_saturation: 65,
  ambient_rgb: usualHalo,
} as const;

/** A profile names only the values of the lights that it turns on, and one kind of halo colour. */
export function profileAction(light: LampState, transition: number): Action {
  const value = (name: keyof typeof usualLight) => light[name] ?? usualLight[name];
  const kind = haloKind(light);
  return {
    main_power: light.main_power === true,
    ambient_power: light.ambient_power === true,
    transition_ms: transition,
    ...(light.main_power && {
      main_brightness: value('main_brightness'),
      main_night: light.main_night === true,
      ...(!light.main_night && { main_kelvin: value('main_kelvin') }),
    }),
    ...(light.ambient_power && {
      ambient_brightness: value('ambient_brightness'),
      ...(kind === 'white'
        ? { ambient_kelvin: value('ambient_kelvin') }
        : kind === 'tone'
          ? { ambient_hue: value('ambient_hue'), ambient_saturation: value('ambient_saturation') }
          : { ambient_rgb: value('ambient_rgb') }),
    }),
  };
}
