import { scheduleTarget, versionQuery } from '../../../shared/ui/react/schedule-link.ts';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { weekOrder, weekdayNames } from '../../../shared/ui/react/week.ts';
import { CardActions, DayMarks } from '../../../shared/ui/react/device-screens.tsx';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { clock, status } from './contracts.ts';
import type { Overview, Profile, Rule, Schedule } from './contracts.ts';
import { Icon } from './icons.tsx';
import { Lamp } from './Lamp.tsx';
import { localInput, rulePayload, scheduleLight } from './schedule-action.ts';
import { ScheduleEditor } from './ScheduleEditor.tsx';

const sources: Record<string, string> = {
  shared: 'מסונכרן',
  pending: 'ממתין לסנכרון',
  conflict: 'התנגשות עריכה',
};

/** The page of the schedules. The editor of the one that is open takes its place. */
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
  if (schedule !== undefined)
    return (
      <ScheduleEditor
        key={schedule?.id ?? 'new'}
        existing={schedule ?? undefined}
        profiles={data?.profiles ?? []}
        busy={disabled}
        save={save}
        close={() => edit(undefined)}
      />
    );
  const listed = data?.schedules.filter(item => day === undefined || (item.kind !== 'once' && item.days.includes(day)));
  return (
    <section className="screen">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>תזמונים</h2>
          <p>שעון ישראל · דורש שרת HomeHub פעיל. בבית מסונכרן מספיק מחשב מאושר אחד עם גישה למנורה.</p>
        </div>
        <button className="primary" disabled={disabled} onClick={() => edit(null)}>
          <Icon name="add" />
          תזמון חדש
        </button>
      </header>
      <div className="schedule-week" role="group" aria-label="סינון לפי יום">
        {weekOrder.map(index => {
          const count =
            data?.schedules.filter(item => item.kind !== 'once' && item.enabled && item.days.includes(index)).length ??
            0;
          return (
            <button key={index} aria-pressed={day === index} onClick={() => showDay(day === index ? undefined : index)}>
              {weekdayNames[index]}
              <small>{count || '·'}</small>
            </button>
          );
        })}
      </div>
      {listed?.length === 0 && (
        <p className="empty">{day === undefined ? 'אין תזמונים שמורים.' : 'אין תזמונים ביום הזה.'}</p>
      )}
      <div className="schedule-list">
        {listed?.map(item => (
          <ScheduleCard
            key={item.id}
            item={item}
            profiles={data?.profiles ?? []}
            disabled={disabled}
            edit={edit}
            toggle={() =>
              void mutate(
                '/schedules/' + item.id + versionQuery(item),
                'PATCH',
                { ...rulePayload(item), enabled: !item.enabled, paused_until: null },
                'התזמון עודכן',
              )
            }
            skip={() =>
              void mutate('/schedules/' + item.id + '/skip' + versionQuery(item), 'POST', undefined, 'התזמון עודכן')
            }
            remove={async () => {
              if (await ask('למחוק את התזמון ״' + item.name + '״?'))
                void mutate('/schedules/' + item.id + versionQuery(item), 'DELETE', undefined, 'התזמון נמחק');
            }}
          />
        ))}
      </div>
      <details className="panel history">
        <summary>היסטוריית ביצועים</summary>
        <ul>
          {data?.history.map(item => (
            <li key={item.id} data-verified={item.status === 'verified'}>
              <strong>{item.name}</strong>
              <span>{status[item.status] ?? item.status}</span>
              <time>{clock.format(item.time * 1000)}</time>
            </li>
          ))}
        </ul>
      </details>
      {confirmation}
    </section>
  );
}

function ScheduleCard({
  item,
  profiles,
  disabled,
  edit,
  toggle,
  skip,
  remove,
}: {
  item: Schedule;
  profiles: Profile[];
  disabled: boolean;
  edit: (schedule: Schedule) => void;
  toggle: () => void;
  skip: () => void;
  remove: () => void;
}) {
  const { title, light } = scheduleLight(item, profiles);
  const [date, once] = localInput(item.at).split('T');
  const hours = [item.kind === 'once' ? once : item.time, item.kind === 'range' ? item.end : null].flatMap(time =>
    time ? [time.slice(0, 5)] : [],
  );
  const next = !item.enabled ? 'מושהה' : item.next ? 'הבא: ' + nearTime(item.next * 1000) : 'ללא מועד קרוב';
  const source = sources[item.source ?? ''];
  return (
    <article {...scheduleTarget(item.id)} className="schedule-card" aria-label={item.name} data-enabled={item.enabled}>
      <Lamp light={light} small />
      <div className="schedule-what">
        <h3>{item.name}</h3>
        <p>{title}</p>
      </div>
      <div className="schedule-when">
        <strong dir="ltr">{hours.join('–')}</strong>
        {item.kind === 'once' ? (
          <small>חד־פעמי · {date?.split('-').reverse().map(Number).join('.')}</small>
        ) : (
          <DayMarks days={item.days} />
        )}
      </div>
      <button
        className="switch"
        role="switch"
        aria-checked={item.enabled}
        aria-label="תזמון פעיל"
        title={item.enabled ? 'השהה' : 'חדש'}
        disabled={disabled}
        onClick={toggle}
      />
      <footer className="card-actions">
        <p>{[item.skipping ? 'דילוג על המועד הבא' : next, source].filter(Boolean).join(' · ')}</p>
        <button disabled={disabled || (!item.next && !item.skipping)} onClick={skip}>
          <Icon name="skip" />
          {item.skipping ? 'בטל דילוג' : 'דלג על הבא'}
        </button>
        <CardActions
          disabled={disabled}
          edit={() => edit(item)}
          copy={() => edit({ ...item, id: '', name: item.name.slice(0, 69) + ' · עותק' })}
          remove={remove}
        />
      </footer>
    </article>
  );
}
