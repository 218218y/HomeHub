import registry from '../../config/apps.json';
import type { Problem } from '../../shared/contracts/home-problems.mts';
import { outcomeWords } from './rule-words.ts';
import { actionLabel, outcomes, reasons } from './system-words.ts';

// What went wrong, in the words of whoever lives in the home: what happened, and what can be done about it.

type Words = { title: string; text: string; advice?: string };
const apps: Readonly<Record<string, { label: string }>> = registry.apps;
const parts: Readonly<Record<string, string>> = {
  platform: 'המערכת',
  gateway: 'השער לגישה מהרשת',
  go2rtc: 'מנוע המצלמות',
};
export const appLabel = (app: string) => apps[app]?.label ?? parts[app] ?? app;

const check = 'בדקו את מצב המכשירים, והפעילו ידנית אם צריך.';
const schedules: Readonly<Record<string, Omit<Words, 'title'>>> = {
  failed: { text: 'התזמון לא בוצע.', advice: check },
  partly: { text: 'התזמון לא הושלם בכל המכשירים.', advice: check },
  unconfirmed: { text: 'הפקודה נשלחה, אבל לא התקבל אישור שהיא בוצעה.', advice: check },
  unreachable: {
    text: 'התזמון לא בוצע: אף מחשב לא הצליח להגיע למכשירים.',
    advice: 'ודאו שהמכשירים מחוברים לחשמל ולרשת הביתית.',
  },
  missed: {
    text: 'התזמון לא בוצע: אף מחשב לא טיפל בו בשעה שנקבעה.',
    advice: 'ודאו שלפחות מחשב אחד בבית דלוק, אינו במצב שינה ומחובר לאינטרנט בשעת התזמון.',
  },
  unserved: {
    text: 'התזמון לא בוצע: אף מחשב לא הגיע למכשיר בשעה שנקבעה.',
    advice: 'ודאו שמחשב אחד לפחות בבית דלוק בשעת התזמון, ושהמכשיר מחובר לחשמל ולרשת.',
  },
  computerOff: {
    text: 'המחשב הזה לא פעל בשעת התזמון. ייתכן שמחשב אחר ביצע אותו.',
    advice: 'ודאו שהמחשב דלוק ואינו במצב שינה בשעת התזמון.',
  },
  lost: { text: 'הביצוע התחיל, אבל התוצאה שלו לא התקבלה.', advice: check },
};
const shared = 'עד לחידוש החיבור, תזמונים משותפים לא יופעלו מהמחשב הזה ושינויים לא יגיעו למחשבים האחרים.';
const conditions: Readonly<Record<string, Words>> = {
  clockAhead: {
    title: 'השעון של המחשב ממהר',
    text: 'תזמונים עלולים להידחות, ופקודות ממחשב אחר עלולות להיכשל.',
    advice: 'בהגדרות Windows, תחת ״שעה ושפה״, לחצו על ״סנכרן עכשיו״.',
  },
  clockBehind: {
    title: 'השעון של המחשב מפגר',
    text: 'תזמונים עלולים להתחיל באיחור, ופקודות ממחשב אחר עלולות להיכשל.',
    advice: 'בהגדרות Windows, תחת ״שעה ושפה״, לחצו על ״סנכרן עכשיו״.',
  },
  cloudOffline: {
    title: 'אין חיבור לסנכרון',
    text: shared,
    advice: 'בדקו את החיבור לאינטרנט. המערכת מנסה שוב לבד.',
  },
  cloudSignIn: { title: 'המחשב התנתק מהסנכרון', text: shared, advice: 'יש לחבר את המחשב מחדש לחשבון הבית.' },
  cloudDenied: { title: 'המחשב אינו מורשה בסנכרון', text: shared, advice: 'יש לאשר את המחשב מחדש בחשבון הבית.' },
  cloudPending: { title: 'המחשב ממתין לאישור', text: shared, advice: 'יש לאשר את המחשב בחשבון הבית.' },
  cloudSettings: { title: 'הגדרות הסנכרון פגומות', text: shared, advice: 'יש לחבר את המחשב מחדש לחשבון הבית.' },
  gatewayRemote: {
    title: 'הגישה מרחוק למחשב הזה אינה פעילה',
    text: 'מכשירים שמחוץ לבית לא יוכלו להתחבר אליו.',
    advice: 'ודאו ש־Tailscale פועל ומחובר במחשב הזה.',
  },
  gatewayLocal: {
    title: 'הגישה למחשב הזה מהרשת הביתית אינה פעילה',
    text: 'מכשירים אחרים בבית לא יוכלו להתחבר אליו ישירות.',
    advice: 'ודאו שהמחשב מחובר לרשת הביתית.',
  },
  gatewaySettings: { title: 'הגדרות הגישה מהרשת פגומות', text: 'ייתכן שמכשירים אחרים לא יוכלו להתחבר למחשב הזה.' },
  backupFailed: { title: 'הגיבוי האוטומטי נכשל', text: 'הגיבוי הקודם נשמר. המערכת תנסה שוב.' },
  backupNoSpace: {
    title: 'אין מקום לגיבוי האוטומטי',
    text: 'בכונן של המחשב לא נשאר מספיק מקום פנוי.',
    advice: 'פנו מקום בכונן.',
  },
  backupPolicy: { title: 'הגדרת הגיבוי האוטומטי פגומה', text: 'עד לתיקון לא נוצרים גיבויים אוטומטיים.' },
  restoreRecovery: { title: 'שחזור נתונים לא הושלם', text: 'יישומים שהיו בשחזור ממתינים להשלמתו.' },
  versionRecoveryRequired: { title: '', text: 'החלפת הגרסה לא הושלמה.', advice: 'נסו לעדכן שוב.' },
  journalUnavailable: {
    title: 'יומן המערכת אינו נשמר',
    text: 'ייתכן שאין מקום בכונן, או שהקובץ תפוס.',
    advice: 'בדקו שיש מקום פנוי בכונן.',
  },
};
const states: Readonly<Record<string, string>> = { retrying: 'היישום לא עלה', degraded: 'היישום עובד חלקית' };

export function problemWords({ kind, app, title, code }: Problem): Words {
  if (kind === 'schedule') return { title, ...(schedules[code] ?? { text: outcomeWords[code] ?? code }) };
  if (kind === 'fault') return { title: appLabel(app), text: `${actionLabel(title)} · ${outcomes[code] ?? code}` };
  const known = conditions[code];
  if (known) return { ...known, title: known.title || `${appLabel(app)}: העדכון לא הושלם` };
  return {
    title: `${appLabel(app)}: היישום אינו תקין`,
    text: (reasons[code] ?? states[code] ?? code) + '.',
    advice: 'המערכת מנסה להפעיל אותו לבד. אם זה נמשך, הפעילו אותו מחדש בדף הניהול.',
  };
}

const written = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'long',
  day: 'numeric',
  month: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
export const moment = (at: number) => written.format(at);

/** When it was, how many times, and whether it is over. */
export function problemTimes({ kind, first, last, count, open }: Problem): string {
  if (kind === 'condition') return open ? `מאז ${moment(first)}` : `${moment(first)} עד ${moment(last)}`;
  const times = count > 1 ? ` · ${count} פעמים מאז ${moment(first)}` : '';
  return moment(last) + times + (kind === 'schedule' && !open ? ' · מאז בוצע כרגיל' : '');
}

/** The whole list as plain text, with the codes, for sending to whoever repairs the software. */
export function problemReport(problems: readonly Problem[]): string {
  const time = (at: number) => new Date(at).toISOString().slice(0, 19) + 'Z';
  return problems
    .map(problem => {
      const { kind, app, code, title, steps, amount, first, last, count, open } = problem;
      const devices = steps.map(step => `  ${step.app} ${step.name}: ${step.code}`);
      const more = (amount === undefined ? '' : ` ${amount}s`) + (kind !== 'fault' && open ? ' open' : '');
      return [`${time(last)} ${kind} ${app} ${title || '-'} ${code}${more} x${count} since ${time(first)}`, ...devices];
    })
    .flat()
    .join('\n');
}
