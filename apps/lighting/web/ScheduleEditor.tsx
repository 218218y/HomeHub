import { useState } from 'react';
import type { FormEvent } from 'react';
import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { serviceNow } from '../../../shared/ui/react/service-clock.ts';
import { weekOrder } from '../../../shared/ui/react/week.ts';
import type { Action, Profile, Rule, Schedule } from './contracts.ts';
import { actions } from './light.ts';
import { Lamp } from './Lamp.tsx';
import { ColorPicker } from './LightFields.tsx';
import { EditorHead } from '../../../shared/ui/react/device-screens.tsx';
import { actionTitles, localInput, scheduleChoice, scheduleLight } from './schedule-action.ts';
import { Track } from './Track.tsx';

const kinds = { weekly: 'שבועי', range: 'טווח שעות', once: 'חד־פעמי', countdown: 'ספירה לאחור' };
type Kind = keyof typeof kinds;
const text = (form: FormData, name: string) => String(form.get(name) ?? '');

function useScheduleForm(existing: Schedule | undefined, save: (rule: Rule) => void) {
  const [kind, setKind] = useState<Kind>(existing?.kind ?? 'weekly');
  const [choice, setChoice] = useState(scheduleChoice(existing));
  const [days, setDays] = useState(existing?.days ?? weekOrder);
  const [level, setLevel] = useState(existing?.action?.main_brightness ?? existing?.action?.ambient_brightness ?? 50);
  const [color, setColor] = useState(existing?.action?.ambient_rgb ?? 0xe68a00);
  const initialAt = localInput(existing?.at);
  const initialPause = localInput(existing?.paused_until);
  const repeating = kind === 'weekly' || kind === 'range';
  const profile = choice.startsWith('profile:') ? choice.slice(8) : null;
  const action: Action | null = profile
    ? null
    : {
        ...(choice === 'existing' ? existing?.action : actions[choice]),
        ...(choice === 'main-level' && { main_brightness: level }),
        ...(choice === 'ambient-level' && { ambient_brightness: level }),
        ...(choice === 'ambient-color' && { ambient_rgb: color }),
      };
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const at = text(form, 'at');
    const paused = text(form, 'paused_until');
    save({
      name: text(form, 'name'),
      kind: kind === 'countdown' ? 'once' : kind,
      action: action && { ...action, transition_ms: Math.round(Number(form.get('transition')) * 1000) },
      profile,
      at:
        kind === 'countdown'
          ? new Date(serviceNow() + Number(form.get('minutes')) * 60_000).toISOString()
          : kind === 'once'
            ? at === initialAt
              ? (existing?.at ?? null)
              : at || null
            : null,
      time: repeating ? text(form, 'time') : null,
      end: kind === 'range' ? text(form, 'end') : null,
      days: repeating ? weekOrder.filter(day => days.includes(day)) : [],
      enabled: form.has('enabled'),
      paused_until: paused === initialPause ? (existing?.paused_until ?? null) : paused || null,
    });
  }
  return {
    ...{ kind, setKind, choice, setChoice, days, setDays, level, setLevel, color, setColor },
    ...{ initialAt, initialPause, repeating, profile, action, submit },
  };
}
type ScheduleForm = ReturnType<typeof useScheduleForm>;

export function ScheduleEditor({
  existing,
  profiles,
  busy,
  save,
  close,
}: {
  existing?: Schedule;
  profiles: Profile[];
  busy: boolean;
  save: (rule: Rule) => void;
  close: () => void;
}) {
  const form = useScheduleForm(existing, save);
  return (
    <form className="screen" onSubmit={form.submit}>
      <EditorHead title={existing?.id ? 'עריכת תזמון' : 'תזמון חדש'} close={close} />
      <fieldset className="editor schedule-editor" disabled={busy}>
        <ActionPanel form={form} existing={existing} profiles={profiles} busy={busy} />
        <TimePanel form={form} existing={existing} />
        <footer className="editor-foot">
          <label className="check">
            <input name="enabled" type="checkbox" defaultChecked={existing?.enabled ?? true} />
            תזמון פעיל
          </label>
          <button className="primary">שמירת התזמון</button>
        </footer>
      </fieldset>
    </form>
  );
}

function ActionPanel({
  form,
  existing,
  profiles,
  busy,
}: {
  form: ScheduleForm;
  existing: Schedule | undefined;
  profiles: Profile[];
  busy: boolean;
}) {
  const { choice, setChoice, level, setLevel, color, setColor, action, profile } = form;
  return (
    <section className="panel" aria-label="מה יקרה">
      <h3>מה יקרה</h3>
      <Lamp light={scheduleLight({ action, profile }, profiles).light} />
      <label>
        שם
        <input name="name" maxLength={80} required defaultValue={existing?.name} autoFocus={!existing?.id} />
      </label>
      <label>
        פעולה
        <select value={choice} onChange={event => setChoice(event.target.value)}>
          <optgroup label="פעולות">
            {Object.entries(actionTitles)
              .filter(([id]) => id !== 'existing' || scheduleChoice(existing) === id)
              .map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
          </optgroup>
          {profiles.length > 0 && (
            <optgroup label="פרופילים">
              {profiles.map(item => (
                <option key={item.id} value={'profile:' + item.id}>
                  {item.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      {choice.endsWith('-level') && (
        <Track
          label="עוצמה"
          look="level"
          min={1}
          max={100}
          value={level}
          unit="%"
          disabled={busy}
          change={setLevel}
          commit={setLevel}
          cancel={() => undefined}
        />
      )}
      {choice === 'ambient-color' && (
        <div className="picked-color">
          צבע
          <ColorPicker label="צבע" value={color} disabled={busy} change={setColor} commit={setColor} />
        </div>
      )}
      <label hidden={choice.startsWith('profile:')}>
        מעבר הדרגתי בשניות
        <input
          type="number"
          name="transition"
          min="0"
          max="10"
          step="any"
          defaultValue={(existing?.action?.transition_ms ?? 0) / 1000}
          disabled={choice.startsWith('profile:')}
        />
      </label>
    </section>
  );
}

function TimePanel({ form, existing }: { form: ScheduleForm; existing: Schedule | undefined }) {
  const { kind, setKind, days, setDays, repeating, initialAt, initialPause } = form;
  return (
    <section className="panel" aria-label="מתי">
      <h3>מתי</h3>
      <div className="choice" role="group" aria-label="תדירות">
        {(Object.keys(kinds) as Kind[]).map(id => (
          <button type="button" key={id} aria-pressed={kind === id} onClick={() => setKind(id)}>
            {kinds[id]}
          </button>
        ))}
      </div>
      <div className="fields">
        <label hidden={kind !== 'once'}>
          תאריך ושעה
          <input name="at" type="datetime-local" step="1" required={kind === 'once'} defaultValue={initialAt} />
        </label>
        <label hidden={!repeating}>
          {kind === 'range' ? 'התחלה' : 'שעה'}
          <input name="time" type="time" required={repeating} defaultValue={existing?.time?.slice(0, 5) ?? '20:00'} />
        </label>
        <label hidden={kind !== 'range'}>
          סיום
          <input
            name="end"
            type="time"
            required={kind === 'range'}
            defaultValue={existing?.end?.slice(0, 5) ?? '22:00'}
          />
        </label>
        <label hidden={kind !== 'countdown'}>
          דקות
          <input name="minutes" type="number" min="1" max="1440" defaultValue={30} required={kind === 'countdown'} />
        </label>
      </div>
      <div hidden={!repeating}>
        <WeekdayPicker
          label="ימי חזרה"
          chosen={day => days.includes(day)}
          toggle={day => setDays(days.includes(day) ? days.filter(value => value !== day) : [...days, day])}
        />
      </div>
      <label>
        מושהה עד
        <input name="paused_until" type="datetime-local" step="1" defaultValue={initialPause} />
      </label>
      <p>השעות לפי שעון ישראל. בסיום טווח שעות התאורה נכבית.</p>
    </section>
  );
}
