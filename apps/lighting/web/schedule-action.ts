// What a schedule does and when, for its editor and for its card. No browser globals.
import type { Action, Profile, Rule } from './contracts.ts';
import { actions } from './light.ts';

export const actionTitles: Record<string, string> = {
  on: 'הדלקת הכול',
  off: 'כיבוי מלא',
  main: 'ראשית בלבד',
  ambient: 'הילה בלבד',
  'main-off': 'כיבוי הראשית',
  'ambient-off': 'כיבוי ההילה',
  'main-level': 'עוצמת הראשית',
  'ambient-level': 'עוצמת ההילה',
  'ambient-color': 'צבע ההילה',
  existing: 'הפעולה השמורה',
};

const jerusalem = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem',
  dateStyle: 'short',
  timeStyle: 'medium',
});
export function localInput(value?: string | null) {
  const wall =
    value && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
      ? jerusalem.format(new Date(value)).replace(' ', 'T')
      : (value ?? '');
  // datetime-local normalizes zero seconds and the form edits at second precision.
  return wall.replace(/\.\d+$/, '').replace(/(T\d{2}:\d{2}):00$/, '$1');
}

const dayOf = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', dateStyle: 'short' });
const hourOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
const dateOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: 'numeric', month: 'numeric' });
const weekdayOf = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long' });

/** When a schedule runs, as it is said: today, tomorrow, a day of this week or a date. */
export function nearTime(time: number, now = Date.now()): string {
  const days = Math.round((Date.parse(dayOf.format(time)) - Date.parse(dayOf.format(now))) / 86_400_000);
  const day =
    days === 0 ? 'היום' : days === 1 ? 'מחר' : days > 1 && days < 7 ? weekdayOf.format(time) : dateOf.format(time);
  return day + ' ב־' + hourOf.format(time);
}

/** The name of the action in the list of the editor, or `profile:` with the profile that it applies. */
export function scheduleChoice(rule?: Pick<Rule, 'action' | 'profile'>) {
  if (!rule) return 'off';
  if (rule.profile) return 'profile:' + rule.profile;
  const keys = Object.keys(rule.action ?? {}).filter(key => key !== 'transition_ms');
  for (const [key, pattern] of Object.entries(actions)) {
    if (
      keys.length === Object.keys(pattern).length &&
      keys.every(field => pattern[field as keyof Action] === rule.action?.[field as keyof Action])
    )
      return key;
  }
  if (keys.length === 1 && keys[0] === 'main_brightness') return 'main-level';
  if (keys.length === 1 && keys[0] === 'ambient_brightness') return 'ambient-level';
  if (keys.length === 1 && keys[0] === 'ambient_rgb') return 'ambient-color';
  return 'existing';
}

/** The words for the action, and the light that it leaves on where the action names it. */
export function scheduleLight(rule: Pick<Rule, 'action' | 'profile'>, profiles: Profile[]) {
  if (rule.profile) {
    const profile = profiles.find(item => item.id === rule.profile);
    return { title: profile?.name ?? 'פרופיל שנמחק', light: profile?.action ?? {} };
  }
  const { action } = rule;
  const choice = scheduleChoice(rule);
  const level = action?.main_brightness ?? action?.ambient_brightness;
  return {
    title: actionTitles[choice] + (choice.endsWith('-level') ? ' · ' + level + '%' : ''),
    // A command for the values of a light is meant for a light that is on.
    light: {
      ...(choice === 'main-level' && { main_power: true }),
      ...(['ambient-level', 'ambient-color'].includes(choice) && { ambient_power: true }),
      ...action,
    },
  };
}

export function rulePayload({ name, kind, action, profile, time, end, at, days, enabled, paused_until }: Rule): Rule {
  return { name, kind, action, profile, time, end, at, days, enabled, paused_until };
}
