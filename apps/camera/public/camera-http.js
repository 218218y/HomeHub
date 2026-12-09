/** @type {Readonly<Record<string, string>>} */
export const cameraErrors = Object.freeze({
  cameraOff: 'המצלמה כבויה. אפשר להפעיל אותה מהאריח.',
  powerUnverified: 'מצב ההפעלה לא אומת. בדקו שוב את מצב המצלמה.',
  cameraEventsUnavailable: 'סיווג האירועים מ־Xiaomi אינו זמין כרגע.',
  cameraBusy: 'המצלמה מטפלת בבקשה נוספת. נסו שוב בעוד רגע.',
  cameraInUse: 'המצלמה פתוחה במקום נוסף. השהו אותה שם ונסו שוב.',
  archiveInUse: 'הקלטה אחרת מנוגנת כרגע. סגרו אותה ונסו שוב.',
  profileUnavailable: 'לא נמצאה הגדרת חיבור עבור המצלמה.',
  profileSignIn: 'החיבור לחשבון Xiaomi דורש אימות מחדש.',
  addressSettingsInvalid: 'קובץ כתובות המצלמות פגום ונשמר לעיון. יש לשחזר עותק תקין לפני שינוי כתובת.',
  addressSettingsUnreadable: 'אין אפשרות לקרוא את קובץ כתובות המצלמות. בדקו הרשאות וגישה לקובץ.',
  addressRecoveryPending: 'עדכון הכתובת טרם הושלם. המערכת מנסה לשחזר את כתובות הערוצים.',
  cameraUnavailable: 'החיבור למצלמה הסתיים. אפשר לנסות שוב.',
  transport: 'המצלמה לא השיבה לפתיחת החיבור.',
  deviceAuthentication: 'המצלמה דחתה את אימות החיבור. בדקו את חשבון Xiaomi וכתובת המצלמה.',
  deviceAuthResponse: 'התקבלה תשובת אימות לא תקינה מהמצלמה. נסו להתחבר שוב.',
  sessionExpired: 'החיבור להקלטות הסתיים. אפשר לנסות שוב.',
  unsupported: 'הפעולה אינה נתמכת במצלמה הזאת.',
  archiveUnavailable: 'כרטיס הזיכרון אינו זמין כרגע. בדקו שהוא מותקן ושההקלטה פעילה.',
  archiveCatalogInvalid: 'המצלמה החזירה רשימת הקלטות פגומה. נסו לרענן.',
  clipMissing: 'הקטע אינו זמין. רעננו את רשימת ההקלטות ונסו שוב.',
  clipIncomplete: 'המצלמה העבירה רק חלק מההקלטה. אפשר לנגן את החלק שהתקבל או לנסות שוב.',
  clipTooLarge: 'הקובץ חורג ממגבלת 16 MiB של קריאת הקובץ הישירה מהמצלמה.',
  archiveUnverified: 'לא ניתן לאמת שהקטע הגיע במלואו עם רצועות המדיה שלו. הקובץ לא נשמר.',
  archiveCapacity: 'אין כרגע מקום פנוי להכנת הורדה. נסו שוב לאחר סיום הורדות אחרות.',
  timedOut: 'המצלמה לא הגיבה בזמן. נסו שוב.',
});

/** @param {{catalogStatus?: string}} data */
export function catalogNotice(data) {
  if (data.catalogStatus === 'stale') return 'מוצגת רשימת הקלטות שמורה. ניתן לרענן את רשימת ההקלטות.';
  if (data.catalogStatus === 'partial') return 'המצלמה החזירה רשימת הקלטות חלקית. אפשר לנסות לרענן.';
  return '';
}

/** @param {Response | Promise<Response>} response */
export async function checked(response) {
  response = await response;
  if (response.ok) return response;
  /** @type {unknown} */
  const payload = await response.json().catch(() => undefined);
  const code = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
    ? payload.error : undefined;
  const message = code && Object.hasOwn(cameraErrors, code) ? cameraErrors[code] : undefined;
  throw Object.assign(new Error(message ?? 'החיבור למציג אינו זמין. נסו שוב.'), { code });
}
