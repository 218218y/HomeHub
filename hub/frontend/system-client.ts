export const labels: Readonly<Record<string, string>> = {
  ready: 'פעיל', degraded: 'תקינות חלקית', starting: 'בהפעלה', retrying: 'ממתין לניסיון חוזר',
  conflict: 'הפורט תפוס', stopped: 'עצור', maintenance: 'בתחזוקה', missing: 'טרם הותקן',
  invalid: 'מצב התקנה פגום',
};
export async function api<T = unknown>(route: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api/v1/system/' + route, options);
  if (response.ok) return response.json();
  const issue = await response.json().catch(() => ({}));
  throw new Error(operationFailure(issue));
}

interface Failure {
  errorCode?: string;
  errorId?: string;
}

export function operationFailure({ errorCode, errorId }: Failure = {}) {
  const messages: Readonly<Record<string, string>> = {
    snapshotChanged: 'הנתונים השתנו בזמן הגיבוי. נסו שוב לאחר שהפעולה הנוכחית תסתיים.',
    accessDenied: 'לא ניתן לגשת לקובץ הנדרש.', fileMissing: 'קובץ נדרש חסר.',
    resourceBusy: 'משאב נדרש נמצא בשימוש.', diskFull: 'אין מספיק מקום פנוי.',
    databaseFailed: 'מסד הנתונים לא השלים את הפעולה.', ioFailed: 'אירעה שגיאה בגישה לאחסון.',
  };
  const message = errorCode && Object.hasOwn(messages, errorCode) ? messages[errorCode] : 'הפעולה נכשלה. אפשר לבדוק את יומן הפעולות.';
  return /^[a-f0-9]{32}$/.test(errorId ?? '') ? message + ' מזהה תקלה ' + errorId : message;
}

export const refreshTime = 5000;
