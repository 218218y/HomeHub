import { useState } from 'react';
import { num } from '../../../shared/ui/react/device-client.ts';
import { EditorHead, Sign } from '../../../shared/ui/react/device-screens.tsx';
import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { modeNames, type Device } from './contracts.ts';
import { ModeIcon, RangeControl, coverage } from './controls.tsx';
import { dayBit, scheduleTime, type ScheduleSettings, type ScheduleValue } from './schedule.ts';
import { signs } from './signs.ts';

type Choice<T> = { value: T; name: string };

/** A choice between a few things. The first of them is often to leave the purifier as it is. */
function Choices<T extends string | number | boolean | undefined>({
  title,
  options,
  value,
  choose,
}: {
  title: string;
  options: Choice<T>[];
  value: T;
  choose: (value: T) => void;
}) {
  return (
    <div className="segment-control">
      <span>{title}</span>
      <div className="choice segments" role="group" aria-label={title}>
        {options.map(option => (
          <button
            type="button"
            key={option.name}
            aria-pressed={option.value === value}
            onClick={() => choose(option.value)}
          >
            {option.name}
          </button>
        ))}
      </div>
    </div>
  );
}

const favorites: Choice<ScheduleSettings['field']>[] = [
  { value: undefined, name: 'העוצמה הקיימת' },
  { value: 'favoriteLevel', name: 'לפי שטח' },
  { value: 'favoriteSpeed', name: 'לפי מהירות' },
];

/** How strong the purifier will work in the mode that was chosen. */
function StrengthFields({
  settings,
  levelField,
  busy,
  change,
}: {
  settings: ScheduleSettings;
  levelField: 'fanLevel' | 'manualLevel' | undefined;
  busy: boolean;
  change: (settings: ScheduleSettings) => void;
}) {
  const { mode, field, value } = settings;
  if (mode === 3)
    return (
      <Choices
        title="עוצמה"
        options={[
          { value: undefined, name: 'הקיימת' },
          ...(levelField ? ['נמוכה', 'בינונית', 'גבוהה'].map((name, index) => ({ value: index + 1, name })) : []),
        ]}
        value={value}
        choose={level =>
          change(level !== undefined && levelField ? { mode: 3, field: levelField, value: level } : { mode: 3 })
        }
      />
    );
  if (mode !== 2) return null;
  const speed = field === 'favoriteSpeed';
  return (
    <>
      <Choices
        title="עוצמה"
        options={favorites}
        value={field}
        choose={next =>
          change(next ? { mode: 2, field: next, value: next === 'favoriteSpeed' ? 800 : 4 } : { mode: 2 })
        }
      />
      {field && (
        <RangeControl
          title={speed ? 'מהירות מועדפת' : 'עוצמה מועדפת'}
          value={value}
          min={speed ? 200 : 0}
          max={speed ? 2300 : 11}
          format={speed ? rpm => `${rpm} RPM` : coverage}
          disabled={busy}
          commit={next => change({ ...settings, value: next })}
        />
      )}
    </>
  );
}

function ModeFields({
  settings,
  change,
}: {
  settings: ScheduleSettings | undefined;
  change: (settings: ScheduleSettings | undefined) => void;
}) {
  return (
    <div className="modes" role="group" aria-label="מצב פעולה">
      <button type="button" aria-pressed={!settings} onClick={() => change(undefined)}>
        <Sign path={signs.power} />
        הקיים
      </button>
      {modeNames.map((name, index) => (
        <button
          type="button"
          key={name}
          aria-pressed={settings?.mode === index}
          onClick={() => change({ mode: index })}
        >
          <ModeIcon mode={index} />
          {name}
        </button>
      ))}
    </div>
  );
}

export function ScheduleEditor({
  device,
  dated,
  existing,
  initial,
  extended,
  busy,
  save,
  close,
}: {
  device: Device;
  dated: boolean;
  existing: boolean;
  initial: ScheduleValue;
  extended: boolean;
  busy: boolean;
  save: (value: ScheduleValue) => void;
  close: () => void;
}) {
  const [value, setValue] = useState(initial);
  const change = (part: Partial<ScheduleValue>) => setValue(current => ({ ...current, ...part }));
  const { settings } = value;
  const reported = num(device.values.fanLevel)
    ? 'fanLevel'
    : num(device.values.manualLevel)
      ? 'manualLevel'
      : undefined;
  const levelField = settings?.field === 'manualLevel' || settings?.field === 'fanLevel' ? settings.field : reported;
  return (
    <form
      className="screen schedule-editor aircare-schedules"
      onSubmit={event => {
        event.preventDefault();
        save(value);
      }}
    >
      <EditorHead title={existing ? 'עריכת תזמון' : 'תזמון חדש'} close={close} />
      <section className="panel" aria-label="מתי">
        <label>
          שם
          <input value={value.name} required maxLength={64} onChange={event => change({ name: event.target.value })} />
        </label>
        <label>
          שעה
          <input
            type="time"
            dir="ltr"
            required
            value={scheduleTime(value.minute)}
            onChange={event => {
              const [hour, minute] = event.target.value.split(':').map(Number);
              if (Number.isFinite(hour) && Number.isFinite(minute)) change({ minute: hour! * 60 + minute! });
            }}
          />
        </label>
        {dated && (
          <Choices
            title="חזרה"
            options={[
              { value: false, name: 'שבועי' },
              { value: true, name: 'חד־פעמי' },
            ]}
            value={value.date !== undefined}
            choose={once => change({ date: once ? '' : undefined, days: once ? 0 : 127 })}
          />
        )}
        {value.date !== undefined ? (
          <label>
            תאריך לפי שעון ישראל
            <input
              required
              type="date"
              value={value.date}
              onChange={event => {
                const date = event.target.value;
                change({ date, days: date ? 1 << new Date(date + 'T00:00:00Z').getUTCDay() : 0 });
              }}
            />
          </label>
        ) : (
          <WeekdayPicker
            label="ימי השבוע"
            chosen={day => Boolean(value.days & dayBit(day))}
            toggle={day => change({ days: value.days ^ dayBit(day) })}
          />
        )}
      </section>
      <section className="panel" aria-label="מה">
        <Choices
          title="פעולה"
          options={[
            { value: true, name: 'הפעלה' },
            { value: false, name: 'כיבוי' },
          ]}
          value={value.power}
          choose={power => change({ power, settings: power ? settings : undefined })}
        />
        {value.power && extended && (
          <>
            <ModeFields settings={settings} change={next => change({ settings: next })} />
            {settings && (
              <StrengthFields
                settings={settings}
                levelField={levelField}
                busy={busy}
                change={next => change({ settings: next })}
              />
            )}
          </>
        )}
      </section>
      <footer className="editor-foot">
        <label className="check">
          <input
            type="checkbox"
            checked={value.enabled}
            onChange={event => change({ enabled: event.target.checked })}
          />
          פעיל
        </label>
        <button type="button" disabled={busy} onClick={close}>
          ביטול
        </button>
        <button className="primary" disabled={busy || !value.days || !value.name.trim()}>
          שמור תזמון
        </button>
      </footer>
    </form>
  );
}
