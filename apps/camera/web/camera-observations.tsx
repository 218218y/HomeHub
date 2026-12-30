import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { ReactNode } from 'react';
import type { CameraObservations } from '../device-observations.mts';
import { recordingLabels } from './storage-controls.tsx';

const statusLabels = {
  ready: 'זמין',
  absent: 'לא הוכנס',
  full: 'מלא',
  fault: 'תקלה בכרטיס',
  formatting: 'באתחול',
  ejected: 'הוצא',
  repairing: 'בתיקון',
  ejecting: 'בניתוק',
  uninitialized: 'טרם אותחל',
  lowSpace: 'מעט מקום פנוי',
  incompatible: 'כרטיס לא תואם',
};

function clockLabel(value: string) {
  return value.endsWith(':00') && value.length === 8 ? value.slice(0, 5) : value;
}

function capacity(kib: number) {
  if (kib === 0) return '0 B';
  const unit = kib >= 1048576 ? 'GiB' : kib >= 1024 ? 'MiB' : 'KiB';
  const size = kib / (unit === 'GiB' ? 1048576 : unit === 'MiB' ? 1024 : 1);
  return size.toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' ' + unit;
}

type Props = { report: CameraObservations; modeControl: boolean; monitoring?: ReactNode; children?: ReactNode };

/** What the camera reports. `modeControl` says that the controls below already show the recording mode. */
export function ObservationCards({ report, modeControl, monitoring, children }: Props) {
  const { recordingMode, localStorage, sdStatus, sdFreePercent, surveillanceStart, surveillanceEnd } = report;
  const storage =
    Boolean(children) ||
    [recordingMode, localStorage, sdStatus, sdFreePercent, report.sdStatusCode].some(value => value !== undefined);
  const time = surveillanceStart && surveillanceEnd;
  const types = [
    ['זיהוי אנשים', report.detectPeople],
    ['זיהוי תנועה', report.detectMotion],
    ['זיהוי קול', report.detectSound],
  ] as const;
  const alerts = time || types.some(([, enabled]) => enabled !== undefined);
  if (!storage && !alerts) return null;
  return (
    <div className="camera-observations" aria-label="מידע מהמצלמה">
      {storage && (
        <section className="camera-observation" aria-label="הקלטה ואחסון">
          <h3>
            <Icon name="sd-card" />
            הקלטה ואחסון
          </h3>
          <dl>
            {recordingMode && !modeControl && (
              <div>
                <dt>מצב הקלטה</dt>
                <dd>{recordingLabels[recordingMode]}</dd>
              </div>
            )}
            {localStorage !== undefined && (
              <div>
                <dt>אחסון בכרטיס</dt>
                <dd data-active={localStorage}>{localStorage ? 'מופעל' : 'מכובה'}</dd>
              </div>
            )}
            {report.sdStatusCode !== undefined && report.sdStatusCode !== 0 && (
              <div>
                <dt>קוד מצב הכרטיס</dt>
                <dd>{report.sdStatusCode}</dd>
              </div>
            )}
            {sdStatus && (
              <div>
                <dt>כרטיס זיכרון</dt>
                <dd>{statusLabels[sdStatus]}</dd>
              </div>
            )}
            {sdFreePercent !== undefined && (
              <div className="camera-storage-free">
                <dt>שטח פנוי בכרטיס</dt>
                <dd>
                  <span dir="ltr">
                    {sdFreePercent > 0 && sdFreePercent < 0.01
                      ? '<0.01'
                      : sdFreePercent.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                    %
                  </span>
                </dd>
                <meter min={0} max={100} value={sdFreePercent} aria-label="שטח פנוי בכרטיס" />
              </div>
            )}
          </dl>
          {report.sdFreeKiB !== undefined && report.sdTotalKiB !== undefined && (
            <p className="camera-card-detail">
              <bdi dir="ltr">{capacity(report.sdFreeKiB)}</bdi> פנויים מתוך{' '}
              <bdi dir="ltr">{capacity(report.sdTotalKiB)}</bdi> בקירוב
            </p>
          )}
          {sdFreePercent === undefined && sdStatus !== 'absent' && sdStatus !== 'ejected' && (
            <p className="camera-card-detail">נתוני הנפח לא התקבלו מהמצלמה.</p>
          )}
          {sdStatus === 'absent' && <p className="camera-card-detail">אין כרטיס במצלמה, ולכן אין מה לפרמט.</p>}
          {children}
        </section>
      )}
      {alerts && (
        <section className="camera-observation" aria-label="מצב הניטור">
          <h3>
            <Icon name="event" />
            מצב הניטור
          </h3>
          <dl>
            {surveillanceStart && surveillanceEnd && (
              <div>
                <dt>חלון ניטור מוגדר</dt>
                <dd dir="ltr">
                  {clockLabel(surveillanceStart)}–{clockLabel(surveillanceEnd)}
                </dd>
              </div>
            )}
            {types.map(([label, enabled]) =>
              enabled === undefined ? null : (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd data-active={enabled}>{enabled ? 'פעיל' : 'כבוי'}</dd>
                </div>
              ),
            )}
          </dl>
          {monitoring && <div className="camera-monitoring-actions">{monitoring}</div>}
        </section>
      )}
    </div>
  );
}
