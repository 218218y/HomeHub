import { useState } from 'react';
import type { CameraObservations, RecordingMode } from '../device-observations.mts';

type Choice =
  | { action: 'recordingMode'; expected: RecordingMode; value: RecordingMode }
  | { action: 'localStorage'; expected: boolean; value: boolean }
  | { action: 'restart' | 'format'; confirmation: string };
export type StorageChange = Choice & { ticket: string };
type Props = {
  name: string;
  report: CameraObservations;
  actions: string[];
  /** The recording modes that this camera takes, in the order it numbers them. */
  modes: RecordingMode[];
  ticket: string;
  disabled: boolean;
  send: (request: StorageChange) => void;
};

export const recordingLabels: Record<RecordingMode, string> = {
  continuous: 'תמיד',
  motion: 'לפי תנועה',
  off: 'כבויה',
};
const titles = {
  format: 'פרמוט כרטיס הזיכרון',
  restart: 'הפעלה מחדש של המצלמה',
  recordingMode: 'שינוי מצב הקלטה',
  localStorage: 'שינוי האחסון בכרטיס',
};

function warning(choice: Choice) {
  switch (choice.action) {
    case 'format':
      return 'כל הקבצים וההקלטות בכרטיס יימחקו לצמיתות, מכל עדשות המצלמה. שמרו מראש עותק של כל מה שדרוש לכם. השידור בדף הזה ייעצר לזמן הפעולה.';
    case 'restart':
      return 'הצפייה וההקלטה ייקטעו זמנית עד שהמצלמה תחזור לרשת.';
    case 'localStorage':
      return choice.value
        ? 'לאפשר שוב שמירת הקלטות בכרטיס?'
        : 'כיבוי האחסון יעצור שמירת הקלטות חדשות בכרטיס. בתקופה זו ייווצר פער בהקלטות.';
    case 'recordingMode':
      return (
        'לשנות את מצב ההקלטה מ״' +
        recordingLabels[choice.expected] +
        '״ ל״' +
        recordingLabels[choice.value] +
        '״? השינוי עשוי להשפיע על שמירת הקלטות חדשות.'
      );
  }
}

export function StorageControls({ name, report, actions, modes, ticket, disabled, send }: Props) {
  const [choice, choose] = useState<Choice | null>(null);
  const [typed, type] = useState('');
  const mode = report.recordingMode;
  const active = report.localStorage;
  const format = choice?.action === 'format';
  function cancel() {
    choose(null);
    type('');
  }
  return (
    <div className="camera-storage-controls">
      {actions.includes('recordingMode') && mode && (
        <label className="camera-card-policy">
          <span>מצב הקלטה</span>
          <select
            aria-label="מצב הקלטה"
            disabled={disabled || !!choice}
            value={mode}
            onChange={event =>
              choose({ action: 'recordingMode', expected: mode, value: event.currentTarget.value as RecordingMode })
            }
          >
            {modes.map(option => (
              <option key={option} value={option}>
                {recordingLabels[option]}
              </option>
            ))}
          </select>
        </label>
      )}
      {actions.includes('localStorage') && active !== undefined && (
        <button
          type="button"
          disabled={disabled || !!choice}
          className="button"
          onClick={() => choose({ action: 'localStorage', expected: active, value: !active })}
        >
          {active ? 'עצירת ההקלטה לכרטיס' : 'הפעלת ההקלטה לכרטיס'}
        </button>
      )}
      {actions.includes('recordingMode') && (
        <small>
          מצב ההקלטה הוא הגדרה של המצלמה.{' '}
          {active !== undefined ? 'מתג האחסון שולט בשמירה בכרטיס.' : 'כדי לוודא שנשמרו קטעים, בדקו את ההקלטות.'}
        </small>
      )}
      {actions.includes('localStorage') && active === false && (
        <small>השמירה בכרטיס כבויה גם אם נבחרה הקלטה תמיד.</small>
      )}
      {report.sdStatus === 'absent' && <small>אין כרטיס במצלמה, ולכן אין מה לפרמט.</small>}
      <div className="camera-card-maintenance">
        {actions.includes('restart') && (
          <button
            className="button"
            type="button"
            disabled={disabled || !!choice}
            onClick={() => choose({ action: 'restart', confirmation: 'restart' })}
          >
            {titles.restart}
          </button>
        )}
        {actions.includes('format') && (
          <button
            type="button"
            className="button camera-card-danger"
            disabled={disabled || !!choice}
            onClick={() => choose({ action: 'format', confirmation: '' })}
          >
            {titles.format}
          </button>
        )}
      </div>
      {choice && (
        <section
          className="camera-card-confirm"
          role="group"
          aria-label={titles[choice.action]}
          ref={box => {
            if (box && !box.contains(document.activeElement)) box.scrollIntoView({ block: 'nearest' });
          }}
        >
          <strong>
            {titles[choice.action]} · <bdi>{name}</bdi>
          </strong>
          <p>{warning(choice)}</p>
          {format && (
            <label>
              לאישור המחיקה הקלידו פרמוט
              <input autoComplete="off" disabled={disabled} value={typed} onChange={e => type(e.currentTarget.value)} />
            </label>
          )}
          <div>
            <button type="button" className="button" disabled={disabled} onClick={cancel}>
              ביטול
            </button>
            <button
              type="button"
              className={format ? 'button camera-card-danger' : 'button primary'}
              disabled={disabled || (format && typed !== 'פרמוט')}
              onClick={() => {
                const request = choice.action === 'format' ? { ...choice, confirmation: typed } : choice;
                cancel();
                send({ ...request, ticket });
              }}
            >
              {format ? 'מחיקה ופרמוט' : choice.action === 'restart' ? 'אישור הפעלה מחדש' : 'אישור שינוי'}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
