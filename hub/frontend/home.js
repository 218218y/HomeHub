export const labels = {
  ready: 'פעיל', degraded: 'תקינות חלקית', starting: 'בהפעלה', retrying: 'ממתין לניסיון חוזר',
  conflict: 'הפורט תפוס', stopped: 'עצור', maintenance: 'בתחזוקה', missing: 'טרם הותקן',
  invalid: 'מצב התקנה פגום',
};
export async function api(route, options) {
  const response = await fetch('/api/v1/system/' + route, options);
  if (response.ok) return response.json();
  const issue = await response.json().catch(() => ({}));
  throw new Error(operationFailure(issue));
}

export function operationFailure({ errorCode, errorId } = {}) {
  const messages = {
    snapshotChanged: 'הנתונים השתנו בזמן הגיבוי. נסו שוב לאחר שהפעולה הנוכחית תסתיים.',
    accessDenied: 'לא ניתן לגשת לקובץ הנדרש.', fileMissing: 'קובץ נדרש חסר.',
    resourceBusy: 'משאב נדרש נמצא בשימוש.', diskFull: 'אין מספיק מקום פנוי.',
    databaseFailed: 'מסד הנתונים לא השלים את הפעולה.', ioFailed: 'אירעה שגיאה בגישה לאחסון.',
  };
  const message = Object.hasOwn(messages, errorCode) ? messages[errorCode] : 'הפעולה נכשלה. אפשר לבדוק את יומן הפעולות.';
  return /^[a-f0-9]{32}$/.test(errorId ?? '') ? message + ' מזהה תקלה ' + errorId : message;
}

export const refreshTime = 5000;
const cards = document.querySelectorAll('[data-app]');
if (cards.length) {
  const refresh = async () => {
    try {
      const { apps } = await api('status', { signal: AbortSignal.timeout(4000) });
      for (const card of cards) {
        const app = apps.find(item => item.id === card.dataset.app);
        card.querySelector('.home-status').textContent = labels[app?.status] || 'מצב לא ידוע';
      }
    } catch {
      for (const card of cards) card.querySelector('.home-status').textContent = 'מצב לא זמין';
    } finally { setTimeout(refresh, refreshTime); }
  };
  void refresh();
}
