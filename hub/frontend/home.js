export const labels = {
  ready: 'פעיל', degraded: 'תקינות חלקית', starting: 'בהפעלה', retrying: 'ממתין לניסיון חוזר',
  conflict: 'הפורט תפוס', stopped: 'עצור', maintenance: 'בתחזוקה', missing: 'טרם הותקן',
  invalid: 'מצב התקנה פגום',
};
export async function api(route, options) {
  const response = await fetch('/api/v1/system/' + route, options);
  if (!response.ok) throw new Error('הפעולה נכשלה. אפשר לבדוק את יומן הפעולות.');
  return response.json();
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
