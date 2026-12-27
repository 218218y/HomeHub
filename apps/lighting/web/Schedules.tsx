import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { weekOrder, weekdayNames } from '../../../shared/ui/react/WeekdayPicker.tsx';
import { clock, status } from './contracts.ts';
import type { Overview, Rule, Schedule } from './contracts.ts';
import { ScheduleEditor, rulePayload } from './Editors.tsx';

/** The page of the schedules, with the editor of the one that is open. */
export function Schedules({
  data,
  disabled,
  day,
  showDay,
  schedule,
  edit,
  mutate,
  save,
}: {
  data: Overview | undefined;
  disabled: boolean;
  day: number | undefined;
  showDay: (day: number | undefined) => void;
  schedule: Schedule | null | undefined;
  edit: (schedule: Schedule | null | undefined) => void;
  mutate: (path: string, method: string, body: unknown, feedback: string) => Promise<unknown>;
  save: (body: Rule) => void;
}) {
  const { ask, confirmation } = useConfirmation();
  return (
    <section className="screen">
      <article className="panel">
        <div className="section-head">
          <div>
            <h2 data-page-entry>תזמונים</h2>
            <p>שעון ישראל · דורש שרת HomeHub פעיל. בבית מסונכרן מספיק מחשב מאושר אחד עם גישה למנורה.</p>
          </div>
          <button className="primary" disabled={disabled} onClick={() => edit(null)}>
            תזמון חדש
          </button>
        </div>
        <div className="schedule-week">
          {weekOrder.map(index => (
            <button key={index} aria-pressed={day === index} onClick={() => showDay(day === index ? undefined : index)}>
              {weekdayNames[index]} ·{' '}
              {data?.schedules.filter(item => item.kind !== 'once' && item.enabled && item.days.includes(index))
                .length ?? 0}
            </button>
          ))}
        </div>
        <div className="rows">
          {data?.schedules
            .filter(item => day === undefined || (item.kind !== 'once' && item.days.includes(day)))
            .map(item => (
              <div className="row" key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <p>
                    {item.kind !== 'once' && item.days.map(index => weekdayNames[index]).join(' ') + ' · '}
                    {item.enabled ? (item.next ? clock.format(item.next * 1000) : 'ללא מועד קרוב') : 'מושהה'}
                    {item.profile && ' · ' + (data.profiles.find(p => p.id === item.profile)?.name ?? '')}
                    {item.source === 'shared'
                      ? ' · מסונכרן'
                      : item.source === 'pending'
                        ? ' · ממתין לסנכרון'
                        : item.source === 'conflict'
                          ? ' · התנגשות עריכה'
                          : ''}
                  </p>
                </div>
                <div className="row-actions">
                  <button disabled={disabled} onClick={() => edit(item)}>
                    ערוך
                  </button>
                  <button
                    disabled={disabled}
                    onClick={() => edit({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
                  >
                    שכפל
                  </button>
                  <button
                    disabled={disabled}
                    onClick={() =>
                      void mutate(
                        '/schedules/' + item.id,
                        'PATCH',
                        { ...rulePayload(item), enabled: !item.enabled, paused_until: null },
                        'התזמון עודכן',
                      )
                    }
                  >
                    {item.enabled ? 'השהה' : 'חדש'}
                  </button>
                  <button
                    disabled={disabled || (!item.next && !item.skipping)}
                    onClick={() => void mutate('/schedules/' + item.id + '/skip', 'POST', undefined, 'התזמון עודכן')}
                  >
                    {item.skipping ? 'בטל דילוג' : 'דלג על הבא'}
                  </button>
                  <button
                    disabled={disabled}
                    onClick={async () => {
                      if (await ask('למחוק את התזמון ״' + item.name + '״?'))
                        void mutate('/schedules/' + item.id, 'DELETE', undefined, 'התזמון נמחק');
                    }}
                  >
                    מחק
                  </button>
                </div>
              </div>
            ))}
        </div>
        <details>
          <summary>היסטוריית ביצועים</summary>
          <ul>
            {data?.history.map(item => (
              <li key={item.id}>
                {item.name} · {clock.format(item.time * 1000)} · {status[item.status] ?? item.status}
              </li>
            ))}
          </ul>
        </details>
      </article>
      {schedule !== undefined && (
        <ScheduleEditor
          key={schedule?.id ?? 'new'}
          existing={schedule ?? undefined}
          profiles={data?.profiles ?? []}
          busy={disabled}
          save={save}
          close={() => edit(undefined)}
        />
      )}
      {confirmation}
    </section>
  );
}
