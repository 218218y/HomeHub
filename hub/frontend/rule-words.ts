import { settingLabels } from '../../apps/camera/web/setting-labels.ts';
import { weekOrder, weekdayNames } from '../../shared/ui/react/week.ts';
import type { Condition, Reading, RuleApp, StateTrigger, Step, Value } from '../../shared/contracts/home-rules.mts';
import type { Place, RestDay, RestTrigger } from '../../shared/contracts/rest-days.mts';
import type { Moment } from './home-schedule-contract.mts';

// What the schedules and rules say, in the words of the home.

export const appNames: Record<RuleApp, string> = {
  climate: 'מזגנים',
  lighting: 'תאורה',
  aircare: 'מטהרי אוויר',
  switcher: 'מתגים',
  camera: 'מצלמות',
  dreame: 'שואבים',
};
export const appIcons: Record<RuleApp, string> = {
  climate: 'climate',
  lighting: 'lighting',
  aircare: 'aircare',
  switcher: 'switcher',
  camera: 'camera',
  dreame: 'robot',
};

type Words = { label: string; unit?: string; choices?: Partial<Record<string, string>>; hint?: string };
const numbered = (...names: string[]) => Object.fromEntries(names.map((name, index) => [index, name]));
const speeds = numbered('אוטומטי', '1', '2', '3', '4', '5');
const light = (prefix: string, name: string): Record<string, Words> => ({
  [prefix + '_power']: { label: name },
  [prefix + '_brightness_step']: {
    label: name + ' · שינוי עוצמה',
    choices: { '-10': 'הפחתה ב־10%', '-5': 'הפחתה ב־5%', 5: 'תוספת 5%', 10: 'תוספת 10%' },
  },
  [prefix + '_kelvin_step']: {
    label: name + ' · שינוי גוון',
    choices: { '-10': 'חם יותר ב־380K', '-5': 'חם יותר ב־190K', 5: 'קר יותר ב־190K', 10: 'קר יותר ב־380K' },
  },
  [prefix + '_brightness']: { label: 'עוצמה', unit: '%' },
  [prefix + '_kelvin']: { label: 'גוון האור', unit: 'K' },
});
const camera = Object.fromEntries(
  Object.entries(settingLabels).map(([field, [label, hint]]): [string, Words] => [field, { label, hint }]),
);
const settingWords: Record<RuleApp, Record<string, Words>> = {
  climate: {
    power: { label: 'הפעלה' },
    mode: { label: 'מצב עבודה', choices: numbered('אוטומטי', 'קירור', 'ייבוש', 'אוורור', 'חימום') },
    temperature: { label: 'טמפרטורה', unit: '°' },
    fan: { label: 'מפוח', choices: speeds },
    vertical: {
      label: 'תריס אנכי',
      choices: numbered(
        ...['ברירת מחדל', 'תנועה מלאה', 'עליון', 'עליון־אמצעי', 'מרכז', 'תחתון־אמצעי', 'תחתון', 'תנועה עליונה'],
        ...['תנועה מרכזית־עליונה', 'תנועה מרכזית', 'תנועה מרכזית־תחתונה', 'תנועה תחתונה'],
      ),
    },
    horizontal: {
      label: 'תריס אופקי',
      choices: numbered('ברירת מחדל', 'תנועה מלאה', 'שמאל קיצוני', 'שמאל', 'מרכז', 'ימין', 'ימין קיצוני'),
    },
    quiet: { label: 'מצב שקט' },
    turbo: { label: 'טורבו' },
    sleep: { label: 'מצב שינה' },
    energy: { label: 'חיסכון' },
    display: { label: 'תצוגה' },
  },
  lighting: { ...light('main', 'תאורה ראשית'), ...light('ambient', 'הילה אחורית') },
  aircare: {
    power: { label: 'הפעלה' },
    mode: { label: 'מצב פעולה', choices: numbered('אוטומטי', 'שינה', 'מועדף', 'דרגות') },
    favoriteLevel: { label: 'עוצמה מועדפת' },
    fanLevel: { label: 'מהירות' },
    anion: { label: 'יוניזציה' },
    sound: { label: 'צלילים' },
    childLock: { label: 'נעילת ילדים' },
    brightness: { label: 'בהירות התצוגה', choices: numbered('כבויה', 'עמומה', 'מלאה') },
  },
  switcher: { power: { label: 'הפעלה' }, minutes: { label: 'כיבוי אחרי', unit: ' דקות' } },
  camera: {
    ...camera,
    power: { label: 'המצלמה' },
    surveillance: { label: 'ניטור ביתי', hint: settingLabels.surveillance![1] },
    alarmInterval: { ...camera.alarmInterval!, unit: ' דקות' },
    detectionSensitivity: {
      ...camera.detectionSensitivity!,
      choices: { low: 'נמוכה', medium: 'בינונית', high: 'גבוהה' },
    },
    nightShot: { ...camera.nightShot!, choices: { off: 'כבויה', on: 'פעילה', automatic: 'אוטומטית' } },
    hdrMode: { ...camera.hdrMode!, choices: { off: 'כבוי', on: 'פעיל', automatic: 'אוטומטי' } },
    speakerVolume: { ...camera.speakerVolume!, unit: '%' },
  },
  dreame: {
    run: {
      label: 'פעולה',
      choices: {
        start: 'התחלת ניקוי',
        pause: 'השהיית הניקוי',
        resume: 'המשך הניקוי',
        dock: 'חזרה לתחנה',
        stop: 'סיום הניקוי',
      },
    },
    childLock: {
      label: 'נעילת ילדים',
      hint: 'נועל את הכפתורים שעל השואב. השליטה מהאפליקציות ומהתזמונים ממשיכה לעבוד.',
    },
  },
};
export const settingLabel = (app: RuleApp, field: string) => settingWords[app][field]?.label ?? field;
export const settingHint = (app: RuleApp, field: string) => settingWords[app][field]?.hint;
export const settingUnit = (app: RuleApp, field: string) => settingWords[app][field]?.unit ?? '';

export function valueLabel(app: RuleApp, field: string, value: Value): string {
  if (typeof value === 'boolean') return value ? 'פעיל' : 'כבוי';
  return settingWords[app][field]?.choices?.[value] ?? value + settingUnit(app, field);
}

const switched = (on: Value) => (on ? 'הדלקה' : 'כיבוי');
/** One step in a few words: what the device is told, the main thing first. */
export function stepWords(app: RuleApp, set: Record<string, Value>): string {
  const { power, ...rest } = set;
  const parts: string[] = [];
  if (power !== undefined) parts.push(switched(power));
  for (const [field, value] of Object.entries(rest)) {
    const label = settingLabel(app, field);
    if (field.endsWith('_power')) parts.push(`${label}: ${switched(value)}`);
    else if (field === 'minutes') parts.push(value === 1 ? 'לדקה אחת' : `ל־${value} דקות`);
    else if (['mode', 'temperature', 'run'].includes(field) || field.endsWith('_brightness'))
      parts.push(valueLabel(app, field, value));
    else if (typeof value === 'boolean') parts.push(`${label}: ${value ? 'הפעלה' : 'כיבוי'}`);
    else parts.push(`${label} ${valueLabel(app, field, value)}`);
  }
  return parts.join(' · ');
}

const phases: Record<string, string> = {
  cleaning: 'מנקה',
  paused: 'בהשהיה',
  returning: 'חוזר לתחנה',
  docked: 'בתחנה',
  idle: 'ממתין מחוץ לתחנה',
  error: 'בתקלה',
};
type ReadingWords = { label: string; unit?: string };
const readingWords: Record<RuleApp, Record<string, ReadingWords>> = {
  climate: {
    power: { label: 'הפעלה' },
    room: { label: 'טמפרטורת החדר', unit: '°' },
    mode: { label: 'מצב עבודה' },
  },
  lighting: { main_power: { label: 'תאורה ראשית' }, ambient_power: { label: 'הילה אחורית' } },
  aircare: {
    power: { label: 'הפעלה' },
    filterRemaining: { label: 'יתרת מסנן', unit: '%' },
    filterDays: { label: 'ימי מסנן שנותרו', unit: ' ימים' },
    fault: { label: 'קוד תקלה במטהר' },
    pm25: { label: 'חלקיקים באוויר', unit: ' µg/m³' },
    temperature: { label: 'טמפרטורה', unit: '°' },
    humidity: { label: 'לחות', unit: '%' },
  },
  switcher: { power: { label: 'הפעלה' }, watts: { label: 'צריכת חשמל', unit: ' ואט' } },
  camera: {},
  dreame: { phase: { label: 'מצב השואב' }, battery: { label: 'סוללה', unit: '%' } },
};
export const readingLabel = (app: RuleApp, field: string) => readingWords[app][field]?.label ?? field;
export const readingUnit = (app: RuleApp, field: string) => readingWords[app][field]?.unit ?? '';
export function readingValue(app: RuleApp, field: string, value: Value): string {
  if (typeof value === 'boolean') return value ? 'דולק' : 'כבוי';
  if (field === 'phase') return phases[value] ?? String(value);
  return field === 'mode' ? valueLabel(app, field, value) : value + readingUnit(app, field);
}
function readingWordsOf({ app, name, field, op, value }: Reading): string {
  const label = ['power', 'phase'].includes(field) ? '' : readingLabel(app, field) + ' ';
  const limit = op === 'above' ? ' ומעלה' : op === 'below' ? ' ומטה' : '';
  return `${name}: ${label}${readingValue(app, field, value)}${limit}`;
}

const dayFormat = new Intl.DateTimeFormat('he', { weekday: 'long', day: 'numeric', month: 'numeric', timeZone: 'UTC' });
export const dateWords = (date: string) => dayFormat.format(Date.parse(date + 'T00:00:00Z'));
/** Days are bits, Sunday first. */
export function daysWords(days: number): string {
  if (days === 127) return 'כל יום';
  if (days === 31) return 'א׳–ה׳';
  if (days === 64) return 'שבת';
  if (days === 96) return 'שישי ושבת';
  return weekOrder
    .filter(day => days & (1 << ((day + 1) % 7)))
    .map(day => weekdayNames[day])
    .join(' ');
}
export const momentWords = (when: Moment) => ('date' in when ? dateWords(when.date) : daysWords(when.days));
export const stateWords = (when: StateTrigger) =>
  'כאשר ' +
  readingWordsOf(when) +
  (when.minutes ? (when.minutes === 1 ? ' במשך דקה' : ` במשך ${when.minutes} דקות`) : '');

export const placeNames: Record<Place, string> = {
  jerusalem: 'ירושלים',
  ashdod: 'אשדוד',
  'beer-sheva': 'באר שבע',
  'beit-shemesh': 'בית שמש',
  'beitar-illit': 'ביתר עילית',
  'bnei-brak': 'בני ברק',
  eilat: 'אילת',
  elad: 'אלעד',
  haifa: 'חיפה',
  'modiin-illit': 'מודיעין עילית',
  netanya: 'נתניה',
  netivot: 'נתיבות',
  'petah-tikva': 'פתח תקווה',
  safed: 'צפת',
  'tel-aviv': 'תל אביב',
  tiberias: 'טבריה',
};
const restDayNames: Record<RestDay, string> = {
  shabbat: 'שבת',
  'new-year': 'ראש השנה',
  atonement: 'יום כיפור',
  sukkot: 'סוכות',
  'simchat-torah': 'שמחת תורה',
  passover: 'פסח',
  'passover-end': 'שביעי של פסח',
  shavuot: 'שבועות',
  between: 'חול המועד',
};
const edgeNames = { before: 'ערב', after: 'מוצאי' };
export const occasionWords = (edge: RestTrigger['edge'], day: RestDay) => `${edgeNames[edge]} ${restDayNames[day]}`;
export const restNames = { all: 'שבת וחג', shabbat: 'שבת', holidays: 'חג' };
export function spanWords(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest && rest !== 30) return `${minutes} דקות`;
  if (!hours) return 'חצי שעה';
  return (hours === 1 ? 'שעה' : hours === 2 ? 'שעתיים' : `${hours} שעות`) + (rest ? ' וחצי' : '');
}
export const restWords = ({ edge, minutes, of, whole }: RestTrigger) =>
  `${edgeNames[edge]} ${restNames[of]}, ${spanWords(minutes)} ${edge === 'before' ? 'לפני' : 'אחרי'} השקיעה` +
  (whole || of === 'shabbat' ? '' : ' · חול המועד כימי חול');

const noRest = { all: 'אין שבת או חג', shabbat: 'אין שבת', holidays: 'אין חג' };
export function conditionWords(condition: Condition): string {
  if (condition.kind === 'state') return readingWordsOf(condition);
  if (condition.kind === 'hours') return `בין ${condition.from} ל־${condition.to}`;
  const { of, before, after } = condition;
  return `${noRest[of]}, החל ${spanWords(before)} לפני השקיעה ועד ${spanWords(after)} אחריה`;
}

export const outcomeWords: Record<string, string> = {
  verified: 'בוצע',
  sent: 'נשלח',
  unconfirmed: 'לא אומת שכל השינויים בוצעו',
  rejected: 'המכשיר לא קיבל את הפעולה',
  unreachable: 'המכשיר לא היה זמין',
  unsupported: 'המכשיר אינו תומך בפעולה',
  conflict: 'בוטל, כי תזמון אחר ביקש פעולה סותרת באותה דקה',
  missed: 'המחשב לא פעל בשעת התזמון',
  unserved: 'אף מחשב לא הגיע אליו',
};
export const refusalWords: Record<string, string> = {
  scheduleConflict: 'התזמון השתנה בינתיים. הרשימה רועננה, ואפשר לנסות שוב.',
  schedule_changed: 'התזמון השתנה בינתיים. הרשימה רועננה, ואפשר לנסות שוב.',
  missing: 'התזמון כבר אינו קיים.',
  schedule_duplicate: 'תזמון זהה כבר קיים במתג.',
  schedule_clock_gap: 'השעה הזאת אינה קיימת ביום מעבר השעון.',
  scheduleNotConfigured: 'סנכרון המטהרים עדיין לא הושלם במחשב הזה.',
  unsupported: 'המכשיר אינו תומך בתזמון כזה.',
};
/** The reason of an application, if it is a sentence for a person or a code that has one. */
export const refusal = (reason: string) =>
  refusalWords[reason] ?? (/[\u05d0-\u05ea]/.test(reason) ? reason : 'האפליקציה לא קיבלה את התזמון.');

/** A name for a schedule that was given none. */
export function suggestedTitle(steps: readonly Pick<Step, 'app' | 'name' | 'set'>[]): string {
  const [first, ...more] = steps;
  if (!first) return '';
  const words = stepWords(first.app, first.set).split(' · ').slice(0, 2).join(' · ');
  const others = more.length ? (more.length === 1 ? ' ומכשיר נוסף' : ` ועוד ${more.length} מכשירים`) : '';
  return [first.name + others, words].filter(Boolean).join(' · ').slice(0, 64);
}
