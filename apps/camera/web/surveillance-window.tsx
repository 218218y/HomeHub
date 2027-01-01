import { useState } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { clockWithSeconds, isWholeDay, type SurveillanceWindow } from '../device-observations.mts';

export type WindowChange = {
  setting: 'surveillanceWindow' | 'patrolWindow' | 'warningWindow';
  expected: SurveillanceWindow;
  value: SurveillanceWindow;
};
type Draft = SurveillanceWindow & { wholeDay: boolean };
type Props = {
  setting?: WindowChange['setting'];
  window: SurveillanceWindow;
  writable: boolean;
  disabled: boolean;
  save: (change: WindowChange) => Promise<boolean>;
};

const minutes = (time: string) => time.slice(0, 5);

/** What the camera gets. A bound that was not touched stays exactly as the camera reported it. */
function changed(window: SurveillanceWindow, draft: Draft): SurveillanceWindow {
  if (isWholeDay(draft) || draft.wholeDay)
    return isWholeDay(window) ? window : { start: '00:00', end: window.end.length === 8 ? '23:59:59' : '23:59' };
  return {
    start: draft.start === minutes(window.start) ? window.start : draft.start,
    end: draft.end === minutes(window.end) ? window.end : draft.end,
  };
}

export function SurveillanceHours({ window, writable, disabled, save, setting = 'surveillanceWindow' }: Props) {
  const patrol = setting === 'patrolWindow';
  const warning = setting === 'warningWindow';
  const title = warning ? 'שעות אזהרה' : patrol ? 'שעות סיור' : 'שעות ניטור ביתי';
  const [draft, setDraft] = useState<Draft>();
  return (
    <section className="camera-observation camera-surveillance" aria-label={title}>
      <div className="camera-surveillance-summary">
        <h3>
          <Icon name="calendar" />
          {title}
        </h3>
        {isWholeDay(window) ? (
          <strong>כל היממה</strong>
        ) : (
          <strong dir="ltr">
            {minutes(window.start)}–{minutes(window.end)}
          </strong>
        )}
        {!writable && (
          <small>
            {warning
              ? 'לעריכה יש לכבות את האזהרה האוטומטית ולרענן'
              : patrol
                ? 'לעריכה יש לכבות את הסיור ולרענן'
                : 'קריאה בלבד במצלמה זו'}
          </small>
        )}
      </div>
      {writable &&
        (draft ? (
          <Editor
            window={window}
            draft={draft}
            edit={setDraft}
            disabled={disabled}
            save={async value => {
              if (await save({ setting, expected: window, value })) setDraft(undefined);
            }}
          />
        ) : (
          <button
            type="button"
            className="button surveillance-edit"
            disabled={disabled}
            onClick={() =>
              setDraft({ start: minutes(window.start), end: minutes(window.end), wholeDay: isWholeDay(window) })
            }
          >
            {warning ? 'עריכת שעות אזהרה' : patrol ? 'עריכת שעות סיור' : 'עריכת שעות ניטור'}
          </button>
        ))}
    </section>
  );
}

function Editor({
  window,
  draft,
  edit,
  disabled,
  save,
}: Omit<Props, 'writable' | 'save'> & {
  draft: Draft;
  edit: (draft: Draft | undefined) => void;
  save: (value: SurveillanceWindow) => Promise<void>;
}) {
  const { start, end, wholeDay } = draft;
  const complete = wholeDay || Boolean(start && end);
  const value = changed(window, draft);
  const same = clockWithSeconds(value.start) === clockWithSeconds(value.end);
  const unchanged = value.start === window.start && value.end === window.end;
  const canSave = complete && !same && !unchanged;
  return (
    <form
      className="surveillance-editor"
      onSubmit={event => {
        event.preventDefault();
        if (!disabled && canSave) void save(value);
      }}
    >
      <label className="setting-switch">
        <span className="setting-switch-copy">
          <strong>כל היממה</strong>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label="כל היממה"
          checked={wholeDay}
          disabled={disabled}
          onChange={event => edit({ ...draft, wholeDay: event.currentTarget.checked })}
        />
      </label>
      {!wholeDay && (
        <>
          <div className="surveillance-hours">
            <label>
              משעה
              <input
                required
                type="time"
                dir="ltr"
                value={start}
                disabled={disabled}
                onChange={event => edit({ ...draft, start: event.currentTarget.value })}
              />
            </label>
            <label>
              עד שעה
              <input
                required
                type="time"
                dir="ltr"
                value={end}
                disabled={disabled}
                onChange={event => edit({ ...draft, end: event.currentTarget.value })}
              />
            </label>
          </div>
          <small>
            {!complete
              ? 'בחרו שעת התחלה ושעת סיום.'
              : same
                ? 'בחרו שעות התחלה וסיום שונות.'
                : start > end
                  ? 'טווח השעות נמשך עד היום הבא.'
                  : 'השעות נשמרות לפי שעון המצלמה.'}
          </small>
        </>
      )}
      <div className="camera-card-maintenance">
        <button type="button" className="button" disabled={disabled} onClick={() => edit(undefined)}>
          ביטול
        </button>
        <button type="submit" className="button primary" disabled={disabled || !canSave}>
          שמירת שעות
        </button>
      </div>
    </form>
  );
}
