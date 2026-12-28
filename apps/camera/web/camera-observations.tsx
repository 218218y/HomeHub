import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { CameraObservations } from '../device-observations.mts';

const recordingLabels = { continuous: 'רציפה', motion: 'לפי תנועה', off: 'כבויה לפי דיווח הדגם' };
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

export function ObservationCards({ report }: { report: CameraObservations }) {
  const { recordingMode, localStorage, sdStatus, sdFreePercent, surveillanceStart, surveillanceEnd } = report;
  const storage = [recordingMode, localStorage, sdStatus, sdFreePercent].some(value => value !== undefined);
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
            {recordingMode && (
              <div>
                <dt>מצב הקלטה מדווח</dt>
                <dd>{recordingLabels[recordingMode]}</dd>
              </div>
            )}
            {localStorage !== undefined && (
              <div>
                <dt>אחסון בכרטיס</dt>
                <dd data-active={localStorage}>{localStorage ? 'מופעל' : 'מכובה'}</dd>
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
                  <span dir="ltr">{sdFreePercent}%</span>
                </dd>
                <meter min={0} max={100} value={sdFreePercent} aria-label="שטח פנוי בכרטיס" />
              </div>
            )}
          </dl>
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
        </section>
      )}
    </div>
  );
}
