import { useState } from 'react';
import { clockWithSeconds, validSurveillanceWindow, type SurveillanceWindow } from '../device-observations.mts';

export type WindowChange = { setting: 'surveillanceWindow'; expected: SurveillanceWindow; value: SurveillanceWindow };

export function SurveillanceEditor({
  window,
  disabled,
  save,
}: {
  window: SurveillanceWindow;
  disabled: boolean;
  save: (change: WindowChange) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<SurveillanceWindow>();
  const seconds = [window.start, window.end].some(time => !clockWithSeconds(time).endsWith(':00'));
  const inputTime = (value: string) => (seconds ? clockWithSeconds(value) : value.slice(0, 5));
  if (!draft) {
    return (
      <button
        type="button"
        className="button surveillance-edit"
        disabled={disabled}
        onClick={() => setDraft({ start: inputTime(window.start), end: inputTime(window.end) })}
      >
        עריכת שעות ניטור
      </button>
    );
  }
  const start = clockWithSeconds(draft.start);
  const end = clockWithSeconds(draft.end);
  const unchanged = start === clockWithSeconds(window.start) && end === clockWithSeconds(window.end);
  const canSave = validSurveillanceWindow(draft) && start !== end && !unchanged;
  return (
    <form
      className="surveillance-editor"
      onSubmit={async event => {
        event.preventDefault();
        if (!disabled && canSave && (await save({ setting: 'surveillanceWindow', expected: window, value: draft })))
          setDraft(undefined);
      }}
    >
      <div className="surveillance-hours">
        <label>
          משעה
          <input
            required
            type="time"
            step={seconds ? 1 : 60}
            dir="ltr"
            value={draft.start}
            disabled={disabled}
            onChange={event => setDraft({ ...draft, start: event.currentTarget.value })}
          />
        </label>
        <label>
          עד שעה
          <input
            required
            type="time"
            step={seconds ? 1 : 60}
            dir="ltr"
            value={draft.end}
            disabled={disabled}
            onChange={event => setDraft({ ...draft, end: event.currentTarget.value })}
          />
        </label>
      </div>
      <small>
        {draft.start && draft.end && start === end
          ? 'בחרו שעות התחלה וסיום שונות.'
          : draft.start && draft.end && start > end
            ? 'חלון הניטור נמשך עד היום הבא.'
            : 'השעות נשמרות לפי שעון המצלמה.'}
      </small>
      <div className="camera-card-maintenance">
        <button type="button" className="button" disabled={disabled} onClick={() => setDraft(undefined)}>
          ביטול
        </button>
        <button type="submit" className="button primary" disabled={disabled || !canSave}>
          שמירת שעות
        </button>
      </div>
    </form>
  );
}
