import type { ReactNode } from 'react';
import registry from '../../config/apps.json';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import type { Reading } from '../../shared/ui/react/usePolling.ts';
import { FloatingNotice, NoticeStack } from '../../shared/ui/react/FloatingNotice.tsx';
import {
  labels,
  operationResult,
  pendingJob,
  readBackups,
  readClusterConfiguration,
  readEvents,
  readOperations,
  readStatus,
  refreshTime,
  validId,
} from './system-client.ts';
import type { AppStatus, JobStatus, MaintenanceJob, SystemBackup, SystemEvent, SystemStatus } from './system-client.ts';
import { useMaintenance } from './useMaintenance.ts';

const date = (value: number | string | null) => (value ? new Date(value).toLocaleString('he-IL') : '—');
const buttonLabels = { start: 'הפעל', stop: 'עצור', restart: 'הפעל מחדש', rollback: 'חזור לגרסה הקודמת' };
type Action = keyof typeof buttonLabels;
const serviceActions: Action[] = ['start', 'stop', 'restart', 'rollback'];
const actions: Readonly<Record<string, string>> = {
  install: 'התקנה',
  update: 'עדכון',
  start: 'הפעלה',
  stop: 'עצירה',
  restart: 'הפעלה מחדש',
  backup: 'גיבוי',
  rollback: 'חזרה לגרסה',
  restore: 'שחזור',
  migrate: 'העברה',
  activate: 'החלפת גרסה',
  preflight: 'בדיקת גרסה',
  watchdog: 'פיקוח',
  recovery: 'התאוששות מעדכון',
  shutdown: 'סגירה',
  shortcuts: 'שחזור קיצורי Dreame',
  'backup-portable': 'גיבוי נייד',
  'transfer-create': 'הכנת העברת מכשירים',
  'backup-auto': 'גיבוי אוטומטי',
  'install-cleanup': 'ניקוי גרסאות קודמות',
  reconcile: 'בדיקת מצב הרכיב',
  health: 'בדיקת בריאות',
  'engine-restart': 'הפעלת מנוע המצלמות',
  replica: 'סנכרון קיצורי Dreame',
  pilot: 'תאורה מתוזמנת',
  'port-reader': 'זיהוי הפורטים בשימוש',
  'platform-selection': 'קריאת גרסת הפלטפורמה',
  'operations-journal': 'יומן המשימות',
  'cloud-agent': 'חיבור לענן',
  'dreame-pilot': 'ניסוי ריצה בענן',
  'dreame-history': 'ריצות Dreame',
  'dreame-manual': 'שליטה ידנית ב־Dreame',
  diagnostics: 'יומן התקלות',
};
// These actions carry the name of the step or of the shared data after the colon.
const actionKinds: Readonly<Record<string, string>> = {
  loop: 'שלב בפיקוח',
  sync: 'סנכרון',
  confirm: 'אימות נתונים מסונכרנים',
};
function actionLabel(action: string): string {
  const [kind = '', name] = action.split(':');
  return actions[action] ?? (name && actionKinds[kind] ? actionKinds[kind] + ' ' + name : action);
}
const outcomes: Readonly<Record<string, string>> = {
  ready: 'הושלם',
  completed: 'הושלם',
  started: 'הופעל',
  rolledBack: 'הגרסה שוחזרה',
  failed: 'נכשל',
  startupFailed: 'ההפעלה נכשלה',
  processExited: 'התהליך נסגר',
  portConflict: 'הפורט תפוס',
  restartPending: 'הפעלה ממתינה',
  forced: 'סגירה מאולצת',
  recovered: 'שוחזר',
  previousStateKept: 'הגרסה הקודמת נשמרה',
  commitRecovered: 'הגרסה החדשה נשמרה',
  rejected: 'הפעולה נדחתה',
  operationFailed: 'הפעולה נכשלה',
  accessDenied: 'אין גישה',
  fileMissing: 'קובץ חסר',
  resourceBusy: 'המשאב בשימוש',
  diskFull: 'אין מקום פנוי',
  databaseFailed: 'שגיאה במסד הנתונים',
  ioFailed: 'שגיאה באחסון',
  timedOut: 'לא התקבלה תשובה בזמן',
  connectionFailed: 'החיבור נכשל',
  serviceFailed: 'השירות נכשל',
  serviceRefused: 'השירות דחה את הבקשה',
  backupStorageUnavailable: 'תיקיית הגיבויים אינה זמינה',
  invalidPolicy: 'הגדרת הגיבוי פגומה',
  faultJournalUnavailable: 'יומן התקלות אינו זמין',
};
const states: Record<JobStatus, string> = {
  queued: 'ממתינה',
  running: 'מתבצעת',
  completed: 'הושלמה',
  failed: 'נכשלה',
  interrupted: 'נקטעה',
};
const reasons: Readonly<Record<string, string>> = {
  portConflict: 'הפורט בשימוש',
  healthUnavailable: 'בדיקת הבריאות אינה זמינה',
  listenerNotOwned: 'בעלות על הפורט טרם אומתה',
  healthIdentityMismatch: 'זהות הגרסה אינה תואמת',
  startupFailed: 'ההפעלה נכשלה',
  processExited: 'התהליך נסגר',
  unhealthy: 'בדיקת הבריאות נכשלה',
  notReady: 'הרכיב מגיב ועדיין אינו מוכן',
  appUnresponsive: 'הרכיב אינו מגיב',
  engineUnresponsive: 'מנוע המצלמות אינו מגיב',
  engineCatalogUnavailable: 'רשימת ערוצי המצלמות אינה זמינה',
  engineBinaryMissing: 'קובץ מנוע go2rtc חסר',
  engineStartFailed: 'הפעלת מנוע go2rtc נכשלה',
  waitingForHealth: 'ממתין לבדיקה',
  rollbackRestartFailed: 'ממתין להפעלת הגרסה הקודמת',
  engineListenerNotOwned: 'בעלות על פורט המנוע טרם אומתה',
  stateCheckFailed: 'קובץ מצב ההתקנה פגום',
  restoreRecoveryRequired: 'ממתין להשלמת התאוששות משחזור שנקטע',
  addressSettingsInvalid: 'קובץ כתובות המצלמות פגום',
  addressSettingsUnreadable: 'קובץ כתובות המצלמות אינו נגיש',
  addressRecoveryUnreadable: 'יומן שחזור כתובות המצלמות אינו נגיש',
  addressRecoveryPending: 'שחזור כתובות מצלמות ממתין',
  addressRecoveryOrphaned: 'שחזור כתובות ממתין לערוצים שהוסרו או השתנו',
  archiveCacheCleanupPending: 'קבצים זמניים של הקלטות ממתינים למחיקה',
  healthStatusExpired: 'תוצאת בדיקת הבריאות פגה',
};

function Freshness({ reading }: { reading: Reading<unknown> }) {
  return (
    <p className="system-freshness" role="status">
      {reading.freshness === 'current' ? undefined : reading.freshness === 'loading' ? (
        'טוען נתונים…'
      ) : reading.freshness === 'unavailable' ? (
        'הנתונים אינם זמינים כרגע.'
      ) : reading.freshness === 'refreshing' ? (
        'מרענן נתונים…'
      ) : (
        <>
          הנתונים המוצגים ישנים. בדיקה אחרונה <bdi>{date(reading.checkedAt)}</bdi>.
        </>
      )}
    </p>
  );
}

function Detail({ label, children, ltr }: { label: string; children: ReactNode; ltr?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <bdi dir={ltr ? 'ltr' : undefined}>{children || '—'}</bdi>
      </dd>
    </>
  );
}

function ComponentPanel({
  id,
  label,
  app,
  disabled,
  freshness,
  submit,
}: {
  id: string;
  label: string;
  app?: AppStatus;
  disabled: boolean;
  freshness: Reading<unknown>['freshness'];
  submit: (action: Action) => void;
}) {
  const allowed = {
    start: app?.desired === 'stopped',
    stop: app?.desired === 'running',
    restart: app?.desired === 'running',
    rollback: Boolean(app?.previous),
  };
  const state = freshness === 'current' ? (app?.status ?? 'unavailable') : freshness;
  return (
    <article data-app={id} data-state={state} className="system-panel">
      <div className="panel-title">
        <h3>
          <a href={app?.url}>{app?.label ?? label}</a>
        </h3>
        <span className="status-text">
          {app ? labels[app.status] : state === 'loading' ? 'בודק מצב…' : 'מצב לא זמין'}
          {(state === 'stale' || state === 'refreshing') && <small>מצב אחרון</small>}
        </span>
      </div>
      <dl className="service-meta">
        <Detail label="גרסה" ltr>
          {app?.active && app.active.version + ' · ' + app.active.buildId.slice(0, 8)}
        </Detail>
        <Detail label="פורט" ltr>
          {app?.port}
        </Detail>
        <Detail label="סיבה">
          {app?.reason && (Object.hasOwn(reasons, app.reason) ? reasons[app.reason] : app.reason)}
        </Detail>
      </dl>
      {id !== 'hub' && (
        <div className="service-actions">
          {serviceActions.map(action => (
            <button
              key={action}
              className="button"
              type="button"
              disabled={disabled || !allowed[action]}
              onClick={() => {
                if (action === 'rollback' && !confirm('לחזור לגרסה הקודמת ולעותק הנתונים שנשמר איתה?')) return;
                submit(action);
              }}
            >
              {buttonLabels[action]}
            </button>
          ))}
        </div>
      )}
      <details className="service-details">
        <summary>פרטי רכיב</summary>
        <dl className="service-meta">
          <Detail label="גרסה קודמת" ltr>
            {app?.previous && app.previous.version + ' · ' + app.previous.buildId.slice(0, 8)}
          </Detail>
          <Detail label="מזהה תהליך" ltr>
            {app?.processId}
          </Detail>
          <Detail label="הופעל">{app?.startedAt && date(app.startedAt)}</Detail>
          <Detail label="נבדק">{app?.checkedAt && date(app.checkedAt)}</Detail>
          {app?.inMaintenance && app.status !== 'maintenance' && <Detail label="תחזוקה">פעולה מתבצעת</Detail>}
          {app?.recovery?.nextAttemptAt && (
            <>
              <Detail label="ניסיון חוזר">{date(app.recovery.nextAttemptAt)}</Detail>
              <Detail label="כשלי התאוששות" ltr>
                {app.recovery.failures}
              </Detail>
            </>
          )}
          {app?.dependency && <Detail label="go2rtc">{app.dependency.ready ? labels.ready : 'לא זמין'}</Detail>}
        </dl>
      </details>
    </article>
  );
}

function BackupDetails({
  entry,
  apps,
  disabled,
  restore,
}: {
  entry: SystemBackup;
  apps: AppStatus[];
  disabled: (app: AppStatus) => boolean;
  restore: (app: AppStatus) => void;
}) {
  return (
    <details>
      <summary>
        {[
          date(entry.createdAt),
          entry.apps.length + ' רכיבים',
          entry.transfer ? 'העברת מכשירים' : entry.portable ? 'גיבוי נייד' : entry.automatic ? 'גיבוי אוטומטי' : null,
          entry.id.slice(0, 8),
        ]
          .filter(Boolean)
          .join(' · ')}
      </summary>
      {entry.transfer ? (
        <p>
          להחלת קובץ העברת המכשירים במחשב זה, הפעילו <code>Manage.cmd transfer-apply all {entry.id} replace</code> בכלי
          הניהול המקומי. הרכיבים יישארו עצורים עד להפעלה ידנית.
        </p>
      ) : entry.portable ? (
        <p>שחזור הגיבוי הנייד זמין דרך כלי הניהול במחשב המקומי.</p>
      ) : (
        <div className="service-actions">
          {apps
            .filter(app => app.id !== 'hub' && app.active && entry.apps.includes(app.id))
            .map(app => (
              <button
                key={app.id}
                className="button"
                type="button"
                disabled={disabled(app)}
                onClick={() => {
                  if (confirm('לשחזר את ' + app.label + ' לגרסה ולנתונים שבגיבוי?')) restore(app);
                }}
              >
                שחזר {app.label}
              </button>
            ))}
        </div>
      )}
    </details>
  );
}

function SharedConfiguration() {
  const reading = usePolling(readClusterConfiguration, refreshTime);
  if (reading.freshness !== 'current') return <Freshness reading={reading} />;
  const data = reading.value;
  if (!data) return <p role="status">ממתין לתמונת מצב מאומתת.</p>;
  return (
    <>
      <dl className="service-meta">
        <Detail label="גרסת קטלוג" ltr>
          {String(data.revisions.catalog)}
        </Detail>
        <Detail label="גרסת הגדרות מיזוג" ltr>
          {String(data.revisions.climate)}
        </Detail>
        <Detail label="גרסת הגדרות תאורה" ltr>
          {String(data.revisions.lighting)}
        </Detail>
      </dl>
      <details className="service-details">
        <summary>מכשירים מסונכרנים ({data.devices.length})</summary>
        {data.devices.length ? (
          <ul className="system-feed">
            {data.devices.map(device => (
              <li key={device.id}>
                <bdi>{device.name}</bdi> · {registry.apps[device.adapter].label}
                {device.room && (
                  <>
                    {' '}
                    · <bdi>{device.room}</bdi>
                  </>
                )}
                <div>
                  <bdi dir="ltr">{device.id}</bdi>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p>קטלוג הבית ריק.</p>
        )}
      </details>
      {(['climate', 'lighting'] as const).map(adapter => (
        <details className="service-details" key={adapter}>
          <summary>
            הגדרות {registry.apps[adapter].label} ({data[adapter].length})
          </summary>
          {data[adapter].length ? (
            <ul className="system-feed">
              {data[adapter].map(item => (
                <li key={item.id}>
                  <bdi>{item.name}</bdi> ·{' '}
                  {item.kind === 'group'
                    ? 'קבוצה'
                    : item.kind === 'profile'
                      ? 'פרופיל'
                      : item.enabled
                        ? 'תזמון פעיל בהגדרות הבית'
                        : 'תזמון מושבת'}
                </li>
              ))}
            </ul>
          ) : (
            <p>אין הגדרות משותפות לרכיב.</p>
          )}
        </details>
      ))}
    </>
  );
}

export function Management() {
  const system = usePolling(readStatus, refreshTime);
  const events = usePolling(readEvents, refreshTime);
  const backups = usePolling(readBackups, refreshTime);
  const operations = usePolling(readOperations, refreshTime);
  const maintenance = useMaintenance(system.value?.operationClock === 1);
  const status = system.value;
  const shadow = status?.cluster?.mode === 'shadow' ? status.cluster : null;
  const lightingPilot = shadow?.lightingPilot;
  const uncertainLightingEvidence =
    lightingPilot?.state === 'uncertain'
      ? new Map([
          ['beginUnconfirmed', 'המחשב לא קיבל אישור לשיגור.'],
          ['notSent', 'המחשב עצר לפני שליחת הפקודה.'],
          ['writeUnverified', 'מצב המנורה לא אומת אחרי ניסיון השליחה.'],
          ['observedExpected', 'המנורה דיווחה על המצב המבוקש. אישור התוצאה עדיין חסר.'],
          ['observedDifferent', 'המנורה דיווחה על מצב שונה מהמצב המבוקש.'],
        ]).get(lightingPilot.lastResult?.evidence ?? '')
      : null;
  const apps = status?.apps ?? [];
  const panels = new Map(
    Object.entries(registry.apps).map(([id, app]) => [
      id,
      { label: app.label, app: undefined as AppStatus | undefined },
    ]),
  );
  for (const app of apps) panels.set(app.id, { label: app.label, app });
  const jobs = operations.value ?? [];
  const pending = new Set([...maintenance.busy, ...jobs.filter(pendingJob).map(job => job.args[0])]);
  const commandsUnavailable =
    system.freshness !== 'current' ||
    operations.freshness !== 'current' ||
    system.checkedAt < maintenance.settledAt ||
    operations.checkedAt < maintenance.settledAt ||
    pending.has('all') ||
    status?.operationJournal === 'journalUnavailable';
  const disabled = (app: AppStatus) =>
    commandsUnavailable ||
    pending.has(app.id) ||
    !app.active ||
    app.inMaintenance ||
    Boolean(shadow && app.id !== 'hub') ||
    ['maintenance', 'conflict'].includes(app.status);
  const alerts = [
    status?.operationJournal === 'journalUnavailable' && 'שמירת יומן המשימות אינה זמינה. המערכת תנסה שוב.',
    status?.eventJournal?.status === 'journalUnavailable' && 'שמירת יומן האירועים ממתינה.',
    status?.eventJournal?.discarded ? `אירועים שחרגו ממגבלת התור ${status.eventJournal.discarded}.` : null,
    status?.versionRecovery?.length &&
      'עסקאות גרסה ממתינות לבדיקה עבור ' + status.versionRecovery.map(item => item.id).join(', ') + '.',
    status?.restoreRecovery &&
      status.restoreRecovery.status !== 'clear' &&
      'התאוששות משחזור ממתינה. המצב זמין דרך Manage.cmd restore-recovery.',
  ].filter(Boolean);
  return (
    <>
      <NoticeStack id="feedback">
        <FloatingNotice kind="warning" message={alerts.join(' ')} />
        {[...maintenance.feedback].map(([id, entry]) => (
          <FloatingNotice
            key={id}
            message={entry.message}
            kind={entry.kind}
            source={validId(id) ? id.slice(0, 8) : panels.get(id)?.label}
            onEmpty={() => maintenance.dismiss(id)}
          />
        ))}
      </NoticeStack>
      {shadow && (
        <ShadowPanel
          shadow={shadow}
          lightingPilot={lightingPilot}
          uncertainLightingEvidence={uncertainLightingEvidence}
          system={system}
        />
      )}
      <section aria-labelledby="services-title">
        <h2 id="services-title">רכיבים</h2>
        <Freshness reading={system} />
        <div id="services" className="system-grid" aria-busy={system.freshness === 'loading'}>
          {[...panels].map(([id, { label, app }]) => (
            <ComponentPanel
              key={id}
              id={id}
              label={label}
              app={app}
              disabled={!app || disabled(app)}
              freshness={system.freshness}
              submit={action => void maintenance.submit('apps/' + id + '/' + action, id)}
            />
          ))}
        </div>
      </section>
      <div className="system-grid system-details">
        <section className="system-panel" aria-labelledby="backups-title">
          <h2 id="backups-title">גיבויים</h2>
          <button
            className="button"
            id="backup"
            type="button"
            disabled={commandsUnavailable || pending.size > 0}
            onClick={() => void maintenance.submit('backups', 'all')}
          >
            גבה את המערכת
          </button>
          <details>
            <summary>העברת מכשירים והגדרות למחשב נוסף</summary>
            <p>
              בכלי הניהול המקומי, הפעילו <code>Manage.cmd transfer-export all DESTINATION</code> ובחרו סיסמה לקובץ.
              במחשב החדש הפעילו <code>Manage.cmd transfer-import ARCHIVE</code>, הזינו את הסיסמה ואשרו את החלת הנתונים.
            </p>
            <p>
              הייבוא מחליף את נתוני הרכיבים שנבחרו, ללא החלפת גרסת התוכנה. תזמונים מקומיים יושבתו; ייתכן צורך בחיבור
              חשבון מחדש.
            </p>
          </details>
          <Freshness reading={backups} />
          {backups.value && (
            <ul className="system-feed" id="backups">
              {!backups.value.length && <li>אין גיבויים שמורים.</li>}
              {backups.value.slice(0, 5).map(entry => (
                <li key={entry.id}>
                  <BackupDetails
                    entry={entry}
                    apps={apps}
                    disabled={app => backups.freshness !== 'current' || disabled(app)}
                    restore={app => void maintenance.submit('backups/' + entry.id + '/' + app.id + '/restore', app.id)}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
        <EventsPanel events={events} />
        <OperationsPanel operations={operations} jobs={jobs} />
      </div>
      <a href="/api/v1/system/support" download="homehub-support.json">
        הורדת דוח תמיכה מצונזר
      </a>
    </>
  );
}

type ShadowStatus = NonNullable<SystemStatus['cluster']>;
function ShadowPanel({
  shadow,
  lightingPilot,
  uncertainLightingEvidence,
  system,
}: {
  shadow: ShadowStatus;
  lightingPilot: ShadowStatus['lightingPilot'];
  uncertainLightingEvidence: string | null | undefined;
  system: Reading<SystemStatus>;
}) {
  return (
    <section className="system-panel" aria-labelledby="shadow-title">
      <h2 id="shadow-title">בית משותף במצב תצוגה</h2>
      {shadow.name && <p>{shadow.name}</p>}
      <p>
        {new Map([
          ['configurationError', 'הגדרות המחשב אינן תקינות.'],
          ['signInRequired', 'נדרשת התחברות של חשבון המחשב.'],
          ['pending', 'המחשב ממתין לאישור בעל הבית.'],
          ['offline', 'הסנכרון כרגע אינו זמין.'],
          ['denied', 'למחשב אין הרשאה לבית.'],
          ['synced', 'תמונת המצב הביתית מסונכרנת.'],
        ]).get(shadow.state) ?? 'מצב הסנכרון אינו זמין.'}
      </p>
      {shadow.lastSync && <p>סנכרון אחרון {new Date(shadow.lastSync).toLocaleString('he-IL')}</p>}
      {lightingPilot && lightingPilot.state !== 'disabled' ? (
        <p>
          {new Map([
            ['configurationError', 'הגדרות פיילוט התאורה אינן תקינות.'],
            ['waitingForSync', 'פיילוט התאורה ממתין לסנכרון של המחשב והמנורה.'],
            ['waitingForApproval', 'פיילוט התאורה ממתין לאישור.'],
            ['checkingDevice', 'החיבור למנורה נבדק.'],
            ['maintenance', 'תזמון מנורת הפיילוט מושהה עד להשלמת תחזוקת התאורה.'],
            ['deviceUnavailable', 'פיילוט התאורה אינו יכול לאמת את המנורה או את החיבור לתיאום.'],
            ['uncertain', 'פיילוט התאורה ממתין לבירור פעולה של בעל הבית.'],
            [
              'ready',
              lightingPilot.writeReady ? 'המחשב כשיר לתזמון הדלקה וכיבוי של מנורת הפיילוט.' : 'כשירות התאורה נבדקת.',
            ],
          ]).get(lightingPilot.state)}
        </p>
      ) : (
        <p>פעולות חומרה מושהות במחשב הזה.</p>
      )}
      {uncertainLightingEvidence && <p>{uncertainLightingEvidence}</p>}
      {system.freshness === 'current' && shadow.state === 'synced' && <SharedConfiguration />}
    </section>
  );
}

function EventsPanel({ events }: { events: Reading<SystemEvent[]> }) {
  return (
    <section className="system-panel" aria-labelledby="events-title">
      <h2 id="events-title">יומן פעולות</h2>
      <Freshness reading={events} />
      {events.value && (
        <ul className="system-feed" id="events">
          {!events.value.length && <li>אין פעולות ביומן.</li>}
          {events.value
            .slice(-10)
            .reverse()
            .map((entry, index) => (
              <li key={entry.date + entry.id + index}>
                {[date(entry.date), entry.id, actionLabel(entry.action), outcomes[entry.outcome] ?? entry.outcome].join(
                  ' · ',
                )}
              </li>
            ))}
        </ul>
      )}
    </section>
  );
}

function OperationsPanel({ operations, jobs }: { operations: Reading<MaintenanceJob[]>; jobs: MaintenanceJob[] }) {
  return (
    <section className="system-panel" aria-labelledby="operations-title">
      <h2 id="operations-title">משימות תחזוקה</h2>
      <Freshness reading={operations} />
      {operations.value && (
        <ul className="system-feed" id="operations">
          {!jobs.length && <li>אין משימות תחזוקה.</li>}
          {jobs.slice(0, 8).map(job => (
            <li key={job.id}>
              {[date(job.queuedAt), actions[job.action] ?? job.action, job.args[0], states[job.status]].join(' · ')}
              {' · '}
              <bdi dir="ltr">{job.id.slice(0, 8)}</bdi>
              {!pendingJob(job) && <div>{operationResult(job)}</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
