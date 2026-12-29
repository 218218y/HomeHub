/** One sign-in to Xiaomi as the service reports it, and the client that asks for it. */
import { array, bool, decode, deviceClient, num, object, str } from '../../../shared/ui/react/device-client.ts';
import { mount } from './contracts.ts';

export const statuses = {
  noAddress: 'Xiaomi לא דיווחה כתובת מקומית',
  offline: 'ממתין לחיבור לרשת',
  reachable: 'זמין ברשת · ממתין לאימות',
  addressConflict: 'המכשיר בכתובת הזו אינו תואם לחשבון',
};
export const problems: Record<string, string> = {
  xiaomiCaptchaLimit: 'בוצעו יותר מדי ניסיונות אימות תמונה. התחברו מחדש.',
  xiaomiCaptchaInvalid: 'קוד האימות שגוי או פג. התחברו מחדש לקבלת תמונה חדשה.',
  xiaomiCaptchaImage: 'לא התקבלה תמונת אימות תקינה מ־Xiaomi. התחברו מחדש.',
  xiaomiAuthorization: 'Xiaomi לא אישרה את החיבור או שההרשאה פגה. התחברו מחדש.',
  xiaomiForbidden:
    'בקשת ההתחברות נדחתה (HTTP 403). לא ניתן לקבוע מהתשובה בלבד אם המקור הוא Xiaomi או גורם בדרך. מסרו לתמיכה את פרטי האבחון שלהלן. אין צורך לשנות את אזור החשבון בגלל שגיאה זו.',
  xiaomiVerification:
    'Xiaomi דורשת אימות חשבון שלא ניתן להשלים במסלול הזה. נסו להתחבר מחדש או להשתמש בכלי החיצוני ובהוספה ידנית.',
  xiaomiEmailUnsupported: 'החשבון אינו מציע אימות במייל. אפשר להשתמש בכלי החיצוני ובהוספה ידנית.',
  xiaomiEmailLimit: 'הגעתם למגבלת ניסיונות האימות או שליחת הקוד. המתינו לפני התחברות מחדש.',
  xiaomiEmailSend:
    'Xiaomi לא אישרה שליחת קוד למייל. ייתכן שקיימת הגבלת שליחה או דרישת אימות נוספת. אין לבצע ניסיונות רבים ברצף.',
  xiaomiEmailInvalid: 'Xiaomi לא אישרה את הקוד. בדקו שהזנתם את הקוד העדכני ונסו שוב.',
  xiaomiEmailFinish: 'לא ניתן היה להשלים את הרשאת החשבון לאחר האימות. התחברו מחדש או השתמשו בהוספה ידנית.',
  xiaomiProtocol: 'התקבלה תשובה לא מזוהה מ־Xiaomi. אפשר לנסות שוב או להשתמש בהוספה ידנית.',
  xiaomiUnavailable: 'השירות של Xiaomi אינו זמין כרגע. בדקו את החיבור לאינטרנט ונסו שוב.',
  xiaomiTransport: 'הקשר עם שרת Xiaomi נותק. נסו להתחבר שוב.',
  xiaomiTls: 'Windows לא הצליח לאמת את תעודת האבטחה של שרת Xiaomi. נסו שוב מאוחר יותר.',
  xiaomiNetFree: 'התקבלה שגיאת HTTP 418 בחיבור המזוהה עם נטפרי. פנו לתמיכת נטפרי לבירור וציינו את פרטי האבחון.',
  xiaomiRequestRejected: 'בקשת החיבור ל־Xiaomi נדחתה עם HTTP 418. פנו לתמיכה עם שלב החיבור ושעת התקלה.',
  xiaomiTimeout: 'החיבור ל־Xiaomi ארך זמן רב מדי. נסו שוב.',
  xiaomiQrExpired: 'תוקף הקוד פג. קבלו קוד חדש כדי להתחבר.',
  xiaomiRateLimit: 'Xiaomi הגבילה את מספר הניסיונות. המתינו מעט לפני ניסיון נוסף.',
  xiaomiInventory: 'לא ניתן לקרוא את רשימת המכשירים מ־Xiaomi. בדקו את האזור ואת הרשאות החשבון.',
  xiaomiSessionExpired: 'זמן הייבוא הסתיים. התחברו מחדש כדי לטעון את הרשימה.',
  xiaomiNoAttempt: 'ההתחברות הזו כבר הסתיימה.',
  xiaomiBusy: 'מבוצעת פעולה מול Xiaomi. נסו שוב בעוד רגע.',
  xiaomiBadSelection: 'רשימת המכשירים השתנתה. רעננו אותה ובחרו שוב.',
};

export const api = deviceClient(
  mount + '/api/xiaomi',
  { 'X-AirCare-Client': 'web' },
  {
    error: code => problems[code] ?? 'הפעולה מול Xiaomi לא הושלמה.',
    renew: async () => {
      await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    },
  },
);

export type Candidate = {
  key: string;
  model: string;
  name: string;
  room: string;
  shared: boolean;
  availability: keyof typeof statuses;
  registered: boolean;
  selectable: boolean;
};
type Result = { key: string; name: string; code: string; id: string | null };
export type Attempt = {
  id: string;
  phase: string;
  method: string;
  challenge: number | null;
  error: string | null;
  errorStage: string | null;
  errorStatus?: number | null;
  emailSent: boolean;
  emailRetrySeconds: number;
  emailCanSend: boolean;
  emailError: string | null;
  errorTarget?: string | null;
  errorResponseType?: string | null;
  errorViaNetFree?: boolean;
  errorAt?: string | null;
  restricted: boolean;
  seconds: number | null;
  devices: Candidate[];
  results: Result[];
};
const phases = new Set([
  'starting',
  'qr',
  'captcha',
  'email',
  'emailSending',
  'emailVerifying',
  'loading',
  'ready',
  'importing',
  'done',
  'failed',
]);
const isCandidate = (x: unknown): x is Candidate =>
  object(x) &&
  str(x.key) &&
  /^[a-f0-9]{24}$/.test(x.key) &&
  str(x.model) &&
  str(x.name) &&
  str(x.room) &&
  bool(x.shared) &&
  bool(x.registered) &&
  bool(x.selectable) &&
  str(x.availability) &&
  Object.hasOwn(statuses, x.availability);
const isResult = (x: unknown): x is Result =>
  object(x) && str(x.key) && str(x.name) && str(x.code) && (x.id === null || (str(x.id) && /^[a-f0-9]{8}$/.test(x.id)));
const isAttempt = (x: unknown): x is Attempt =>
  object(x) &&
  str(x.id) &&
  /^[a-f0-9]{32}$/.test(x.id) &&
  str(x.phase) &&
  phases.has(x.phase) &&
  (x.method === 'qr' || x.method === 'password') &&
  (x.challenge === null ||
    (num(x.challenge) && Number.isInteger(x.challenge) && x.challenge >= 1 && x.challenge <= 4)) &&
  bool(x.emailSent) &&
  num(x.emailRetrySeconds) &&
  bool(x.emailCanSend) &&
  (x.emailError === null || str(x.emailError)) &&
  (x.error === null || str(x.error)) &&
  (x.errorStage === null || str(x.errorStage)) &&
  bool(x.restricted) &&
  (x.errorStatus == null || num(x.errorStatus)) &&
  (x.errorTarget == null || str(x.errorTarget)) &&
  (x.errorResponseType == null || str(x.errorResponseType)) &&
  (x.errorViaNetFree === undefined || bool(x.errorViaNetFree)) &&
  (x.errorAt == null || str(x.errorAt)) &&
  (x.seconds === null || num(x.seconds)) &&
  array(x.devices, isCandidate) &&
  array(x.results, isResult);
export const current = (x: unknown) =>
  decode<{ attempt: Attempt | null }>(x, object(x) && (x.attempt === null || isAttempt(x.attempt)));
export const attempt = (x: unknown) => decode<Attempt>(x, isAttempt(x));
