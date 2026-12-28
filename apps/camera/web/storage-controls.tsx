import { useState } from 'react';
import type { CameraObservations, RecordingMode } from '../device-observations.mts';
import { ActionConfirm } from './action-confirm.tsx';

type Choice =
  | { action: 'recordingMode'; expected: RecordingMode; value: RecordingMode }
  | { action: 'localStorage'; expected: boolean; value: boolean }
  | { action: 'format'; confirmation: string };
export type StorageChange = (Choice | { action: 'restart'; confirmation: 'restart' }) & { ticket: string };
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
/** Typed by the person before a card is erased, and checked by the server. */
const formatWord = 'פרמוט';
const titles = {
  format: 'פרמוט כרטיס הזיכרון',
  recordingMode: 'שינוי מצב הקלטה',
  localStorage: 'שינוי האחסון בכרטיס',
};

function warning(choice: Choice) {
  switch (choice.action) {
    case 'format':
      return 'כל הקבצים וההקלטות בכרטיס יימחקו לצמיתות, מכל עדשות המצלמה. שמרו מראש עותק של כל מה שדרוש לכם. השידור בדף הזה ייעצר לזמן הפעולה.';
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
  const mode = report.recordingMode;
  const active = report.localStorage;
  const erasing = choice?.action === 'format';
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
      <div className="camera-card-maintenance">
        {actions.includes('format') && (
          <button
            type="button"
            className="button camera-card-danger"
            disabled={disabled || !!choice}
            onClick={() => choose({ action: 'format', confirmation: formatWord })}
          >
            {titles.format}
          </button>
        )}
      </div>
      {choice && (
        <ActionConfirm
          key={choice.action}
          title={titles[choice.action]}
          name={name}
          warning={warning(choice)}
          agree={erasing ? 'מחיקה ופרמוט' : 'אישור שינוי'}
          {...(erasing && { word: formatWord })}
          disabled={disabled}
          cancel={() => choose(null)}
          confirm={() => {
            choose(null);
            send({ ...choice, ticket });
          }}
        />
      )}
    </div>
  );
}
