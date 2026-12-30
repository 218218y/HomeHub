import { useState } from 'react';
import { EditorHead } from '../../../shared/ui/react/device-screens.tsx';
import { WeekdayPicker } from '../../../shared/ui/react/WeekdayPicker.tsx';
import type { Device, Plan } from './contracts.ts';
import { heading } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { Icon } from './icons.tsx';
import { dayPresets, daysText, lengthOf, overlaps, sameDays, type Draft } from './schedule-plan.ts';
import { ScheduleWeek } from './ScheduleWeek.tsx';

/** The schedule that is open: a saved one by its id, and a new one, perhaps with the times of another, without. */
export type Editing = { device: string; id?: string; draft: Draft };
export const emptyDraft: Draft = { start: '', end: '', days: [] };

export function ScheduleEditor({
  editing,
  devices,
  tone,
  plan,
  choose,
  disabled,
  save,
  close,
}: {
  editing: Editing;
  /** The devices that a new schedule can be given to. */
  devices: Device[];
  tone: number;
  plan: Plan | undefined;
  choose: (device: string) => void;
  disabled: boolean;
  save: (draft: Draft) => void;
  close: () => void;
}) {
  const [draft, setDraft] = useState(editing.draft);
  const set = (part: Partial<Draft>) => setDraft({ ...draft, ...part });
  const { start, end, days } = draft;
  const timed = Boolean(start && end && start !== end);
  const complete = timed && days.length > 0;
  const crowded = complete && overlaps(draft, plan?.items ?? [], editing.id);
  const device = devices.find(item => item.id === editing.device);
  const others = (plan?.items ?? []).filter(item => item.id !== editing.id && item.days.length > 0);
  return (
    <form
      className="screen"
      onSubmit={event => {
        event.preventDefault();
        if (complete) save({ start, end, days });
      }}
    >
      <EditorHead title={editing.id ? 'עריכת תזמון' : 'תזמון חדש'} close={close} />
      <fieldset className="editor" disabled={disabled}>
        <section className="panel" aria-label="מתי">
          {!editing.id && devices.length > 1 && (
            <label>
              מכשיר
              <select value={editing.device} onChange={event => choose(event.target.value)}>
                {devices.map(item => (
                  <option key={item.id} value={item.id}>
                    {heading(item)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="times">
            <label>
              שעת הפעלה
              <input type="time" required value={start} onChange={event => set({ start: event.target.value })} />
            </label>
            <label>
              שעת כיבוי
              <input type="time" required value={end} onChange={event => set({ end: event.target.value })} />
            </label>
          </div>
          <div className="choice" role="group" aria-label="בחירת ימים מהירה">
            {dayPresets.map(preset => (
              <button
                type="button"
                key={preset.label}
                aria-pressed={sameDays(preset.days, days)}
                onClick={() => set({ days: [...preset.days] })}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <WeekdayPicker
            label="ימים"
            chosen={day => days.includes(day)}
            toggle={day => set({ days: days.includes(day) ? days.filter(value => value !== day) : [...days, day] })}
          />
        </section>
        <section className="panel" aria-label="כך זה ייראה בשבוע">
          <h3 dir="auto">{device && heading(device)}</h3>
          <p>
            {complete
              ? `${daysText(days)} · פועל ${lengthText(lengthOf(draft))}${end < start ? ' · נכבה למחרת' : ''}`
              : start && start === end
                ? 'שעת הכיבוי צריכה להיות שונה משעת ההפעלה.'
                : 'בחרו שעות וימים כדי לראות את התזמון בשבוע.'}
          </p>
          <ScheduleWeek
            label="התזמון בשבוע"
            items={[
              ...others.map(item => ({ ...item, key: item.id, name: 'תזמון קיים', tone })),
              ...(timed ? [{ ...draft, key: 'draft', name: 'התזמון הזה', tone, enabled: true, chosen: true }] : []),
            ]}
          />
        </section>
        <footer className="editor-foot">
          {crowded && (
            <p className="crowded" role="status">
              <Icon name="warning" />
              השעות חופפות לתזמון פעיל אחר במכשיר.
            </p>
          )}
          <button className="primary" disabled={!complete}>
            שמירה במכשיר
          </button>
        </footer>
      </fieldset>
    </form>
  );
}
