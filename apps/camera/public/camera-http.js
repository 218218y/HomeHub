import { readJson } from './bounded-json.js';
/** @type {Readonly<Record<string, string>>} */
export const cameraErrors = Object.freeze({
  cameraOff: 'המצלמה כבויה. אפשר להפעיל אותה מהאריח.',
  powerUnverified: 'מצב ההפעלה לא אומת. בדקו שוב את מצב המצלמה.',
  cameraSettingsUnverified: 'השינוי לא אומת במצלמה. רעננו את ההגדרות כדי לבדוק את המצב הנוכחי.',
  cameraStorageConfirmationExpired: 'האישור פג או שהגדרות המצלמה השתנו. רעננו ופתחו אישור חדש.',
  cameraSettingRejected: 'המצלמה דחתה את השינוי.',
  cameraAnglesChanged: 'רשימת הזוויות השתנתה בינתיים. היא נטענה שוב.',
  angleNameTaken: 'כבר יש זווית בשם הזה.',
  anglesFull: 'הרשימה מלאה. מחקו זווית שאינה בשימוש.',
  anglesUnreadable: 'אין אפשרות לקרוא או לשמור את הזוויות במחשב.',
  cameraEventsUnavailable: 'סיווג האירועים מ־Xiaomi אינו זמין כרגע.',
  cameraBusy: 'המצלמה מטפלת בבקשה נוספת. נסו שוב בעוד רגע.',
  cameraInUse: 'המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.',
  cameraFull: 'המצלמה פתוחה כבר במספר הצפיות המרבי שהיא מאפשרת. סגרו אותה במחשב או בטלפון אחר ונסו שוב.',
  archiveInUse: 'הקלטה אחרת מנוגנת כרגע. סגרו אותה ונסו שוב.',
  profileUnavailable: 'לא נמצאה הגדרת חיבור עבור המצלמה.',
  profileSignIn: 'החיבור לחשבון Xiaomi דורש אימות מחדש.',
  addressSettingsInvalid: 'קובץ כתובות המצלמות פגום ונשמר לעיון. יש לשחזר עותק תקין לפני שינוי כתובת.',
  addressSettingsUnreadable: 'אין אפשרות לקרוא את קובץ כתובות המצלמות. בדקו הרשאות וגישה לקובץ.',
  addressRecoveryPending: 'עדכון הכתובת טרם הושלם. המערכת מנסה לשחזר את כתובות הערוצים.',
  cameraUnavailable: 'החיבור למצלמה הסתיים. אפשר לנסות שוב.',
  transport: 'המצלמה לא השיבה לפתיחת החיבור.',
  addressConflict: 'מכשיר אחר ברשת משתמש בכתובת של המצלמה ומפריע לחיבור. קבעו בנתב כתובת קבועה ושונה לכל אחד מהם.',
  deviceAuthentication: 'המצלמה דחתה את אימות החיבור. בדקו את חשבון Xiaomi וכתובת המצלמה.',
  deviceAuthResponse: 'התקבלה תשובת אימות לא תקינה מהמצלמה. נסו להתחבר שוב.',
  sessionExpired: 'החיבור להקלטות הסתיים. אפשר לנסות שוב.',
  unsupported: 'הפעולה אינה נתמכת במצלמה הזאת.',
  archiveUnavailable: 'כרטיס הזיכרון אינו זמין כרגע. בדקו שהוא מותקן ושההקלטה פעילה.',
  archiveCardMissing: 'המצלמה לא החזירה רשימת הקלטות. בדקו שיש בה כרטיס זיכרון תקין.',
  archiveCatalogInvalid: 'המצלמה החזירה רשימת הקלטות פגומה. נסו לרענן.',
  clipMissing: 'הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.',
  clipIncomplete: 'המצלמה העבירה רק חלק מההקלטה. אפשר לנגן את החלק שהתקבל או לנסות שוב.',
  clipTooLarge: 'הקובץ חורג ממגבלת 16 MiB של קריאת הקובץ הישירה מהמצלמה.',
  archiveUnverified: 'לא ניתן לאמת שהקטע הגיע במלואו עם רצועות המדיה שלו. הקובץ לא נשמר.',
  archiveCapacity: 'אין כרגע מקום פנוי להכנת הורדה. נסו שוב לאחר סיום הורדות אחרות.',
  timedOut: 'המצלמה לא הגיבה בזמן. נסו שוב.',
  fastVideoWaits: 'ממתין שהמצלמה תתפנה. הסרטון נבנה רק כשלא צופים בה במחשב שמכין אותו.',
  fastVideoEmpty: 'לא נמצאו הקלטות בשעות האלה.',
  fastVideoDiskFull: 'אין במחשב מספיק מקום פנוי. פנו מקום, והעבודה תימשך לבד.',
  fastVideoCameraMissing: 'המצלמה אינה מוגדרת כרגע במחשב.',
  fastVideoWriteFailed: 'שמירת הסרטון במחשב נכשלה. המחשב ינסה שוב בעוד זמן קצר.',
  fastVideosUnreadable: 'אין אפשרות לקרוא את רשימת הסרטונים. הקובץ נשמר לעיון ולא הוחלף.',
  fastVideoMissing: 'הסרטון כבר אינו קיים. הרשימה מתעדכנת.',
  fastVideoLimit: 'הגעתם למספר המרבי למצלמה אחת. מחקו פריט ישן ונסו שוב.',
});

/** @param {{catalogStatus?: string}} data */
export function catalogNotice(data) {
  if (data.catalogStatus === 'stale') return 'מוצגת רשימת הקלטות שמורה. ניתן לרענן את רשימת ההקלטות.';
  if (data.catalogStatus === 'partial') return 'המצלמה החזירה רשימת הקלטות חלקית. אפשר לנסות לרענן.';
  return '';
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidReply = () => new Error('התקבלה תשובה לא תקינה מהמציג. נסו שוב.');

// Replies that decide what the page offers or sends next are checked before use.
// A missing field must not read as "the camera is off" or "the address changed".

/** @param {unknown} value */
export function decodePowerState(value) {
  if (!record(value) || typeof value.on !== 'boolean') throw invalidReply();
  return { on: value.on };
}

/** @param {unknown} value */
export function decodeControlTicket(value) {
  if (!record(value) || typeof value.ticket !== 'string' || !/^[a-f0-9]{48}$/.test(value.ticket)) throw invalidReply();
  return value.ticket;
}

/** @param {unknown} value */
export function decodeLocateResult(value) {
  if (!record(value) || typeof value.changed !== 'boolean' || typeof value.addressChanged !== 'boolean')
    throw invalidReply();
  return {
    changed: value.changed,
    addressChanged: value.addressChanged,
    retryInMs:
      value.status === 'deferred' && typeof value.retryInMs === 'number' && Number.isFinite(value.retryInMs)
        ? value.retryInMs
        : undefined,
  };
}

/** @param {unknown} value */
export function decodePresentation(value) {
  if (!record(value) || typeof value.alias !== 'string' || typeof value.room !== 'string') throw invalidReply();
  return { alias: value.alias, room: value.room };
}

/** @param {Response | Promise<Response>} response */
export async function checked(response) {
  response = await response;
  if (response.ok) return response;
  // Older relays also send error envelopes as text/plain. This path can
  // only explain a failed request, never establish command success.
  const payload = await readJson(response, AbortSignal.timeout(4000), 64 * 1024, true).catch(() => undefined);
  throw cameraFailure(payload && typeof payload === 'object' && 'error' in payload ? payload.error : undefined);
}

// Faults that a new connection to the same camera can solve. The others need the
// viewer: another view holds the camera, the recording is gone, or access is denied.
const passing = new Set([
  'sessionExpired',
  'cameraBusy',
  'cameraUnavailable',
  'clipIncomplete',
  'transport',
  'timedOut',
  'archiveUnavailable',
]);

/** @param {unknown} error */
export function passingFailure(error) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  // A lost network or gateway reports no camera code.
  return typeof code === 'string' ? passing.has(code) : true;
}

/** @param {unknown} reported */
export function cameraFailure(reported) {
  const code = typeof reported === 'string' ? reported : undefined;
  const message = code && Object.hasOwn(cameraErrors, code) ? cameraErrors[code] : undefined;
  return Object.assign(new Error(message ?? 'החיבור למציג אינו זמין. נסו שוב.'), { code });
}
