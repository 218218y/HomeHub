import { api, labels, operationFailure, refreshTime } from './system-client.ts';

const template = document.querySelector('#service-template');
const services = document.querySelector('#services');
const feedback = document.querySelector('#feedback');
const maintenanceWarning = document.querySelector('#maintenance-warning');
const backup = document.querySelector('#backup');
const nodes = new Map();
const busy = new Set();
const date = value => value ? new Date(value).toLocaleString('he-IL') : '—';

function info(list, caption, value, ltr = false) {
  const title = document.createElement('dt');
  title.textContent = caption;
  const description = document.createElement('dd');
  const text = document.createElement('bdi');
  text.textContent = value || '—';
  if (ltr) text.dir = 'ltr';
  description.append(text);
  list.append(title, description);
}

function render(app) {
  let panel = nodes.get(app.id);
  if (!panel) {
    panel = template.content.firstElementChild.cloneNode(true);
    panel.dataset.app = app.id;
    panel.querySelector('h3 a').textContent = app.label;
    services.append(panel);
    nodes.set(app.id, panel);
  }
  panel.dataset.state = app.status;
  panel.querySelector('h3 a').href = app.url;
  panel.querySelector('.status-text').textContent = labels[app.status] || 'מצב לא ידוע';
  const details = panel.querySelector('dl');
  details.replaceChildren();
  info(details, 'גרסה', app.active && app.active.version + ' · ' + app.active.buildId.slice(0, 8), true);
  if (app.previous) info(details, 'גרסה קודמת', app.previous.version + ' · ' + app.previous.buildId.slice(0, 8), true);
  info(details, 'פורט', String(app.port), true);
  if (app.processId) info(details, 'מזהה תהליך', String(app.processId), true);
  if (app.startedAt) info(details, 'הופעל', date(app.startedAt));
  if (app.checkedAt) info(details, 'נבדק', date(app.checkedAt));
  if (app.inMaintenance && app.status !== 'maintenance') info(details, 'תחזוקה', 'פעולה מתבצעת');
  if (app.reason) info(details, 'סיבה', {
    portConflict: 'הפורט בשימוש', healthUnavailable: 'בדיקת הבריאות אינה זמינה',
    listenerNotOwned: 'בעלות על הפורט טרם אומתה', healthIdentityMismatch: 'זהות הגרסה אינה תואמת',
    startupFailed: 'ההפעלה נכשלה', processExited: 'התהליך נסגר', unhealthy: 'בדיקת הבריאות נכשלה',
    notReady: 'הרכיב מגיב ועדיין אינו מוכן', appUnresponsive: 'הרכיב אינו מגיב',
    engineUnresponsive: 'מנוע המצלמות אינו מגיב', engineCatalogUnavailable: 'רשימת ערוצי המצלמות אינה זמינה',
    waitingForHealth: 'ממתין לבדיקה', rollbackRestartFailed: 'ממתין להפעלת הגרסה הקודמת',
    engineListenerNotOwned: 'בעלות על פורט המנוע טרם אומתה',
    stateCheckFailed: 'קובץ מצב ההתקנה פגום',
    restoreRecoveryRequired: 'ממתין להשלמת התאוששות משחזור שנקטע',
    addressSettingsInvalid: 'קובץ כתובות המצלמות פגום', addressSettingsUnreadable: 'קובץ כתובות המצלמות אינו נגיש',
    addressRecoveryUnreadable: 'יומן שחזור כתובות המצלמות אינו נגיש', addressRecoveryPending: 'שחזור כתובות מצלמות ממתין',
    addressRecoveryOrphaned: 'שחזור כתובות ממתין לערוצים שהוסרו או השתנו',
    archiveCacheCleanupPending: 'קבצים זמניים של הקלטות ממתינים למחיקה',
  }[app.reason] || app.reason);
  if (app.recovery?.nextAttemptAt) {
    info(details, 'ניסיון חוזר', date(app.recovery.nextAttemptAt));
    info(details, 'כשלי התאוששות', String(app.recovery.failures), true);
  }
  if (app.dependency) info(details, 'go2rtc', app.dependency.ready ? labels.ready : 'לא זמין');
  for (const button of panel.querySelectorAll('button')) {
    button.hidden = app.id === 'hub';
    const allowed = { start: app.desired === 'stopped', stop: app.desired === 'running',
      restart: app.desired === 'running', rollback: Boolean(app.previous) };
    button.disabled = !app.active || app.inMaintenance || ['maintenance', 'conflict'].includes(app.status) ||
      busy.has(app.id) || !allowed[button.dataset.action];
  }
}

function feed(selector, text, empty) {
  const list = document.querySelector(selector);
  list.replaceChildren(...(text.length ? text : [empty]).map(line => {
    const item = document.createElement('li');
    if (typeof line === 'string') item.textContent = line;
    else item.append(line);
    return item;
  }));
}
const actions = { install: 'התקנה', update: 'עדכון', start: 'הפעלה', stop: 'עצירה', restart: 'הפעלה מחדש',
  backup: 'גיבוי', rollback: 'חזרה לגרסה', restore: 'שחזור', migrate: 'העברה', activate: 'החלפת גרסה',
  preflight: 'בדיקת גרסה', watchdog: 'פיקוח', recovery: 'התאוששות מעדכון',
  shutdown: 'סגירה', shortcuts: 'שחזור קיצורי Dreame', 'backup-portable': 'גיבוי נייד', 'backup-auto': 'גיבוי אוטומטי' };
const outcomes = { ready: 'הושלם', completed: 'הושלם', started: 'הופעל', rolledBack: 'הגרסה שוחזרה',
  failed: 'נכשל', startupFailed: 'ההפעלה נכשלה', processExited: 'התהליך נסגר', portConflict: 'הפורט תפוס',
  restartPending: 'הפעלה ממתינה', forced: 'סגירה מאולצת', recovered: 'שוחזר',
  previousStateKept: 'הגרסה הקודמת נשמרה', commitRecovered: 'הגרסה החדשה נשמרה' };

let revision = 0;
let currentApps = [];
function backupEntry(entry) {
  const detail = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = [date(entry.createdAt), entry.apps.length + ' רכיבים',
    ...(entry.portable ? ['גיבוי נייד'] : entry.automatic ? ['גיבוי אוטומטי'] : []), entry.id.slice(0, 8)].join(' · ');
  detail.append(summary);
  if (entry.portable) {
    const text = document.createElement('p');
    text.textContent = 'שחזור הגיבוי הנייד זמין דרך כלי הניהול במחשב המקומי.';
    detail.append(text);
    return detail;
  }
  for (const app of currentApps.filter(app => app.id !== 'hub' && app.active && entry.apps.includes(app.id))) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.textContent = 'שחזר ' + app.label;
    button.disabled = busy.has(app.id) || app.inMaintenance || ['maintenance', 'conflict'].includes(app.status);
    button.addEventListener('click', () => {
      if (!confirm('לשחזר את ' + app.label + ' לגרסה ולנתונים שבגיבוי?')) return;
      button.disabled = true;
      void post('backups/' + entry.id + '/' + app.id + '/restore', app.id);
    });
    detail.append(button);
  }
  return detail;
}

async function refresh() {
  const current = ++revision;
  const results = await Promise.allSettled(['status', 'events', 'backups', 'operations'].map(route =>
    api(route, { signal: AbortSignal.timeout(4500) })));
  if (current !== revision) return;
  const [status, events, backups, jobs] = results;
  if (status.status === 'fulfilled') {
    services.querySelector('p')?.remove();
    currentApps = status.value.apps;
    currentApps.forEach(render);
    const alerts = [];
    if (status.value.operationJournal === 'journalUnavailable') alerts.push('שמירת יומן המשימות אינה זמינה. המערכת תנסה שוב.');
    if (status.value.eventJournal?.status === 'journalUnavailable') {
      alerts.push('שמירת יומן האירועים ממתינה. תוצאות הפעולות מוצגות בנפרד.');
    }
    if (status.value.eventJournal?.discarded) alerts.push(`אירועים שחרגו ממגבלת התור: ${status.value.eventJournal.discarded}.`);
    if (status.value.versionRecovery?.length) {
      alerts.push('עסקאות גרסה ממתינות לבדיקה עבור ' + status.value.versionRecovery.map(item => item.id).join(', ') + '.');
    }
    if (status.value.restoreRecovery && status.value.restoreRecovery.status !== 'clear') {
      alerts.push('התאוששות משחזור ממתינה. המצב זמין דרך Manage.cmd restore-recovery.');
    }
    maintenanceWarning.hidden = !alerts.length;
    maintenanceWarning.textContent = alerts.join(' ');
  } else if (!nodes.size) services.querySelector('p').textContent = 'מצב הרכיבים אינו זמין כרגע.';
  if (events.status === 'fulfilled') feed('#events', events.value.slice(-10).reverse().map(entry =>
    [date(entry.date), entry.id, actions[entry.action], outcomes[entry.outcome]].filter(Boolean).join(' · ')), 'אין פעולות ביומן.');
  if (backups.status === 'fulfilled') {
    const open = new Set([...document.querySelectorAll('#backups details[open]')].map(detail => detail.dataset.id));
    feed('#backups', backups.value.slice(0, 5).map(entry => {
      const detail = backupEntry(entry);
      detail.dataset.id = entry.id;
      detail.open = open.has(entry.id);
      return detail;
    }), 'אין גיבויים שמורים.');
  }
  if (jobs.status === 'fulfilled') {
    const states = { queued: 'ממתינה', running: 'מתבצעת', completed: 'הושלמה', failed: 'נכשלה', interrupted: 'נקטעה' };
    feed('#operations', jobs.value.slice(0, 8).map(job => [date(job.queuedAt), actions[job.action],
      job.args[0], states[job.status], job.id.slice(0, 8)].filter(Boolean).join(' · ')), 'אין משימות תחזוקה.');
  }
}

async function post(path, key) {
  busy.add(key);
  feedback.textContent = 'הפעולה מתבצעת…';
  try {
    const job = await api(path, { method: 'POST',
      headers: { 'X-HomeHub-Client': 'management', Prefer: 'respond-async' },
      signal: AbortSignal.timeout(10000) });
    feedback.textContent = 'הפעולה מתבצעת · ' + job.id.slice(0, 8);
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      const detail = await api('operations/' + job.id, { signal: AbortSignal.timeout(6500) });
      if (detail.status === 'queued' || detail.status === 'running') continue;
      if (detail.status !== 'completed') throw new Error(detail.status === 'interrupted' ?
        'הפעולה נקטעה. בדקו את מצב הרכיב ואת היומן.' : operationFailure(detail));
      feedback.textContent = detail.action === 'backup' && detail.result?.id ?
        'הגיבוי נשמר. מזהה גיבוי ' + detail.result.id : 'הפעולה הושלמה.';
      break;
    }
  } catch (error) { feedback.textContent = error.message; }
  finally { busy.delete(key); await refresh(); }
}

services.addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled) return;
  const panel = button.closest('[data-app]');
  const id = panel.dataset.app;
  if (button.dataset.action === 'rollback' && !confirm('לחזור לגרסה הקודמת ולעותק הנתונים שנשמר איתה?')) return;
  for (const control of panel.querySelectorAll('button')) control.disabled = true;
  void post('apps/' + id + '/' + button.dataset.action, id);
});
backup.addEventListener('click', async () => {
  backup.disabled = true;
  try { await post('backups', 'backup'); }
  finally { backup.disabled = false; }
});
async function poll() {
  try { await refresh(); }
  finally { setTimeout(poll, refreshTime); }
}
void poll();
