import type { ReactNode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import registry from '../../config/apps.json';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import type { Reading } from '../../shared/ui/react/usePolling.ts';
import {
  labels, operationResult, pendingJob, readBackups, readEvents, readOperations, readStatus, refreshTime, validId,
} from './system-client.ts';
import type { AppStatus, JobStatus, SystemBackup } from './system-client.ts';
import { useMaintenance } from './useMaintenance.ts';

const date = (value: number | string | null) => value ? new Date(value).toLocaleString('he-IL') : '—';
const buttonLabels = { start: 'הפעל', stop: 'עצור', restart: 'הפעל מחדש', rollback: 'חזור לגרסה הקודמת' };
type Action = keyof typeof buttonLabels;
const serviceActions: Action[] = ['start', 'stop', 'restart', 'rollback'];
const actions: Readonly<Record<string, string>> = {
  install: 'התקנה', update: 'עדכון', start: 'הפעלה', stop: 'עצירה', restart: 'הפעלה מחדש',
  backup: 'גיבוי', rollback: 'חזרה לגרסה', restore: 'שחזור', migrate: 'העברה', activate: 'החלפת גרסה',
  preflight: 'בדיקת גרסה', watchdog: 'פיקוח', recovery: 'התאוששות מעדכון', shutdown: 'סגירה',
  shortcuts: 'שחזור קיצורי Dreame', 'backup-portable': 'גיבוי נייד', 'backup-auto': 'גיבוי אוטומטי',
};
const outcomes: Readonly<Record<string, string>> = {
  ready: 'הושלם', completed: 'הושלם', started: 'הופעל', rolledBack: 'הגרסה שוחזרה',
  failed: 'נכשל', startupFailed: 'ההפעלה נכשלה', processExited: 'התהליך נסגר', portConflict: 'הפורט תפוס',
  restartPending: 'הפעלה ממתינה', forced: 'סגירה מאולצת', recovered: 'שוחזר',
  previousStateKept: 'הגרסה הקודמת נשמרה', commitRecovered: 'הגרסה החדשה נשמרה',
};
const states: Record<JobStatus, string> = {
  queued: 'ממתינה', running: 'מתבצעת', completed: 'הושלמה', failed: 'נכשלה', interrupted: 'נקטעה',
};
const reasons: Readonly<Record<string, string>> = {
  portConflict: 'הפורט בשימוש', healthUnavailable: 'בדיקת הבריאות אינה זמינה',
  listenerNotOwned: 'בעלות על הפורט טרם אומתה', healthIdentityMismatch: 'זהות הגרסה אינה תואמת',
  startupFailed: 'ההפעלה נכשלה', processExited: 'התהליך נסגר', unhealthy: 'בדיקת הבריאות נכשלה',
  notReady: 'הרכיב מגיב ועדיין אינו מוכן', appUnresponsive: 'הרכיב אינו מגיב',
  engineUnresponsive: 'מנוע המצלמות אינו מגיב', engineCatalogUnavailable: 'רשימת ערוצי המצלמות אינה זמינה',
  engineBinaryMissing: 'קובץ מנוע go2rtc חסר', engineStartFailed: 'הפעלת מנוע go2rtc נכשלה',
  waitingForHealth: 'ממתין לבדיקה', rollbackRestartFailed: 'ממתין להפעלת הגרסה הקודמת',
  engineListenerNotOwned: 'בעלות על פורט המנוע טרם אומתה', stateCheckFailed: 'קובץ מצב ההתקנה פגום',
  restoreRecoveryRequired: 'ממתין להשלמת התאוששות משחזור שנקטע',
  addressSettingsInvalid: 'קובץ כתובות המצלמות פגום', addressSettingsUnreadable: 'קובץ כתובות המצלמות אינו נגיש',
  addressRecoveryUnreadable: 'יומן שחזור כתובות המצלמות אינו נגיש', addressRecoveryPending: 'שחזור כתובות מצלמות ממתין',
  addressRecoveryOrphaned: 'שחזור כתובות ממתין לערוצים שהוסרו או השתנו',
  archiveCacheCleanupPending: 'קבצים זמניים של הקלטות ממתינים למחיקה',
  healthStatusExpired: 'תוצאת בדיקת הבריאות פגה',
};

function Freshness({ reading }: { reading: Reading<unknown> }) {
  return <p className="system-freshness" role="status">
    {reading.freshness === 'current' ? undefined : reading.freshness === 'loading' ? 'טוען נתונים…' :
      reading.freshness === 'unavailable' ? 'הנתונים אינם זמינים כרגע.' :
      <>הנתונים המוצגים ישנים. בדיקה אחרונה <bdi>{date(reading.checkedAt)}</bdi>.</>}
  </p>;
}

function Detail({ label, children, ltr }: { label: string; children: ReactNode; ltr?: boolean }) {
  return <><dt>{label}</dt><dd><bdi dir={ltr ? 'ltr' : undefined}>{children || '—'}</bdi></dd></>;
}

function ComponentPanel({ app, disabled, stale, submit }: {
  app: AppStatus; disabled: boolean; stale: boolean; submit: (action: Action) => void;
}) {
  const allowed = { start: app.desired === 'stopped', stop: app.desired === 'running',
    restart: app.desired === 'running', rollback: Boolean(app.previous) };
  return <article data-app={app.id} data-state={stale ? 'stale' : app.status} className="system-panel">
    <div className="panel-title">
      <h3><a href={app.url}>{app.label}</a></h3>
      <span className="status-text">{stale ? 'מצב אחרון · ' : ''}{labels[app.status]}</span>
    </div>
    <dl className="service-meta">
      <Detail label="גרסה" ltr>{app.active && app.active.version + ' · ' + app.active.buildId.slice(0, 8)}</Detail>
      {app.previous && <Detail label="גרסה קודמת" ltr>{app.previous.version + ' · ' + app.previous.buildId.slice(0, 8)}</Detail>}
      <Detail label="פורט" ltr>{app.port}</Detail>
      {app.processId && <Detail label="מזהה תהליך" ltr>{app.processId}</Detail>}
      {app.startedAt && <Detail label="הופעל">{date(app.startedAt)}</Detail>}
      {app.checkedAt && <Detail label="נבדק">{date(app.checkedAt)}</Detail>}
      {app.inMaintenance && app.status !== 'maintenance' && <Detail label="תחזוקה">פעולה מתבצעת</Detail>}
      {app.reason && <Detail label="סיבה">{Object.hasOwn(reasons, app.reason) ? reasons[app.reason] : app.reason}</Detail>}
      {app.recovery?.nextAttemptAt && <>
        <Detail label="ניסיון חוזר">{date(app.recovery.nextAttemptAt)}</Detail>
        <Detail label="כשלי התאוששות" ltr>{app.recovery.failures}</Detail>
      </>}
      {app.dependency && <Detail label="go2rtc">{app.dependency.ready ? labels.ready : 'לא זמין'}</Detail>}
    </dl>
    {app.id !== 'hub' && <div className="service-actions">
      {serviceActions.map(action => <button key={action} className="button" type="button"
        disabled={disabled || !allowed[action]} onClick={() => {
          if (action === 'rollback' && !confirm('לחזור לגרסה הקודמת ולעותק הנתונים שנשמר איתה?')) return;
          submit(action);
        }}>{buttonLabels[action]}</button>)}
    </div>}
  </article>;
}

function BackupDetails({ entry, apps, disabled, restore }: {
  entry: SystemBackup; apps: AppStatus[]; disabled: (app: AppStatus) => boolean; restore: (app: AppStatus) => void;
}) {
  return <details>
    <summary>{[date(entry.createdAt), entry.apps.length + ' רכיבים',
      entry.portable ? 'גיבוי נייד' : entry.automatic ? 'גיבוי אוטומטי' : null, entry.id.slice(0, 8)].filter(Boolean).join(' · ')}</summary>
    {entry.portable ? <p>שחזור הגיבוי הנייד זמין דרך כלי הניהול במחשב המקומי.</p> :
      <div className="service-actions">{apps.filter(app => app.id !== 'hub' && app.active && entry.apps.includes(app.id))
        .map(app => <button key={app.id} className="button" type="button" disabled={disabled(app)} onClick={() => {
          if (confirm('לשחזר את ' + app.label + ' לגרסה ולנתונים שבגיבוי?')) restore(app);
        }}>שחזר {app.label}</button>)}</div>}
  </details>;
}

export function Management() {
  const system = usePolling(readStatus, refreshTime);
  const events = usePolling(readEvents, refreshTime);
  const backups = usePolling(readBackups, refreshTime);
  const operations = usePolling(readOperations, refreshTime);
  const maintenance = useMaintenance(system.value?.operationClock === 1);
  const status = system.value;
  const apps = status?.apps ?? [];
  const jobs = operations.value ?? [];
  const pending = new Set([...maintenance.busy, ...jobs.filter(pendingJob).map(job => job.args[0])]);
  const commandsUnavailable = system.freshness !== 'current' || operations.freshness !== 'current' ||
    system.checkedAt < maintenance.settledAt || operations.checkedAt < maintenance.settledAt ||
    pending.has('all') || status?.operationJournal === 'journalUnavailable';
  const disabled = (app: AppStatus) => commandsUnavailable || pending.has(app.id) ||
    !app.active || app.inMaintenance || ['maintenance', 'conflict'].includes(app.status);
  const alerts = [
    status?.operationJournal === 'journalUnavailable' && 'שמירת יומן המשימות אינה זמינה. המערכת תנסה שוב.',
    status?.eventJournal?.status === 'journalUnavailable' && 'שמירת יומן האירועים ממתינה.',
    status?.eventJournal?.discarded ? `אירועים שחרגו ממגבלת התור ${status.eventJournal.discarded}.` : null,
    status?.versionRecovery?.length && 'עסקאות גרסה ממתינות לבדיקה עבור ' + status.versionRecovery.map(item => item.id).join(', ') + '.',
    status?.restoreRecovery && status.restoreRecovery.status !== 'clear' &&
      'התאוששות משחזור ממתינה. המצב זמין דרך Manage.cmd restore-recovery.',
  ].filter(Boolean);
  return <>
    <div id="feedback" role="status">
      {[...maintenance.feedback].map(([id, message]) =>
        <p key={id}>{message}{validId(id) && <> <bdi dir="ltr">{id.slice(0, 8)}</bdi></>}</p>)}
    </div>
    {alerts.length > 0 && <p id="maintenance-warning" role="alert">{alerts.join(' ')}</p>}
    <section aria-labelledby="services-title">
      <h2 id="services-title">רכיבים</h2>
      <Freshness reading={system} />
      <div id="services" className="system-grid" aria-busy={system.freshness === 'loading'}>
        {system.freshness === 'loading' && Object.entries(registry.apps).map(([id, app]) =>
          <article key={id} className="system-panel"><h3>{app.label}</h3></article>)}
        {apps.map(app =>
        <ComponentPanel key={app.id} app={app} disabled={disabled(app)} stale={system.freshness !== 'current'}
          submit={action => void maintenance.submit('apps/' + app.id + '/' + action, app.id)} />)}</div>
    </section>
    <div className="system-grid system-details">
      <section className="system-panel" aria-labelledby="backups-title">
        <h2 id="backups-title">גיבויים</h2>
        <button className="button" id="backup" type="button" disabled={commandsUnavailable || pending.size > 0}
          onClick={() => void maintenance.submit('backups', 'all')}>גבה את המערכת</button>
        <Freshness reading={backups} />
        {backups.value && <ul className="system-feed" id="backups">
          {!backups.value.length && <li>אין גיבויים שמורים.</li>}
          {backups.value.slice(0, 5).map(entry => <li key={entry.id}><BackupDetails entry={entry} apps={apps}
            disabled={app => backups.freshness !== 'current' || disabled(app)}
            restore={app => void maintenance.submit('backups/' + entry.id + '/' + app.id + '/restore', app.id)} /></li>)}
        </ul>}
      </section>
      <section className="system-panel" aria-labelledby="events-title">
        <h2 id="events-title">יומן פעולות</h2>
        <Freshness reading={events} />
        {events.value && <ul className="system-feed" id="events">
          {!events.value.length && <li>אין פעולות ביומן.</li>}
          {events.value.slice(-10).reverse().map((entry, index) => <li key={entry.date + entry.id + index}>
            {[date(entry.date), entry.id, actions[entry.action] ?? entry.action,
              outcomes[entry.outcome] ?? entry.outcome].join(' · ')}
          </li>)}
        </ul>}
      </section>
      <section className="system-panel" aria-labelledby="operations-title">
        <h2 id="operations-title">משימות תחזוקה</h2>
        <Freshness reading={operations} />
        {operations.value && <ul className="system-feed" id="operations">
          {!jobs.length && <li>אין משימות תחזוקה.</li>}
          {jobs.slice(0, 8).map(job => <li key={job.id}>
            {[date(job.queuedAt), actions[job.action] ?? job.action, job.args[0], states[job.status]].join(' · ')}
            {' · '}<bdi dir="ltr">{job.id.slice(0, 8)}</bdi>
            {!pendingJob(job) && <div>{operationResult(job)}</div>}
          </li>)}
        </ul>}
      </section>
    </div>
    <a href="/api/v1/system/support" download="homehub-support.json">הורדת דוח תמיכה מצונזר</a>
  </>;
}

const mount = typeof document === 'undefined' ? null : document.getElementById('management');
if (mount?.querySelector('#services')) hydrateRoot(mount, <Management />);
else if (mount) createRoot(mount).render(<Management />);
