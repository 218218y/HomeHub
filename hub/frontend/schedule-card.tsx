import { useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { civil, type RuleApp } from '../../shared/contracts/home-rules.mts';
import { appIcons, appNames, conditionWords, dateWords, momentWords, restWords, stateWords } from './rule-words.ts';
import type { Item, Upcoming } from './schedule-list.ts';

const Mark = ({ app }: { app: RuleApp }) => (
  <span className={'plan-mark app-' + app} title={appNames[app]}>
    <Icon name={appIcons[app]} />
  </span>
);

/** One thing that is going to happen, on the line of its day. */
export function UpcomingRow({ row: { time, item } }: { row: Upcoming }) {
  const [first] = item.steps;
  return (
    <li>
      <bdi>{time}</bdi>
      {first && <Mark app={first.app} />}
      <span>
        <strong>{item.steps.map(({ words }) => words).join(' · ')}</strong>
        <small>
          {item.steps.flatMap(({ names }) => names).join(', ') || item.title}
          {item.only.length > 0 && ' · בתנאי'}
        </small>
      </span>
    </li>
  );
}

const notes = { pending: 'ממתין לסנכרון', conflict: 'שינויים מתנגשים', paused: 'מושהה', skipping: 'מדלג על הפעם הבאה' };

export function ScheduleCard({
  item,
  control,
  href,
  enable,
  edit,
  remove,
  run,
}: {
  item: Item;
  control: boolean;
  /** Its place in the page of the application that keeps it. */
  href?: string | undefined;
  enable: (enabled: boolean) => Promise<void>;
  edit?: () => void;
  remove?: () => void;
  run?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const { title, enabled, over, when, end, only, steps, note, native, next, occasion } = item;
  const rest = when && 'edge' in when ? when : undefined;
  const coming = rest && next !== null ? civil(next) : undefined;
  const switchable = control && !over && native?.manage !== 'none';
  return (
    <article className="plan-card" data-off={!enabled || over || undefined}>
      <header>
        <Mark app={steps[0]!.app} />
        <h3>{title}</h3>
        {switchable && (
          <input
            type="checkbox"
            role="switch"
            aria-label={'פעיל: ' + title}
            checked={enabled}
            disabled={busy}
            onChange={event => {
              setBusy(true);
              void enable(event.currentTarget.checked).finally(() => setBusy(false));
            }}
          />
        )}
      </header>
      {when && 'time' in when ? (
        <p className="plan-time">
          <bdi>{end ? `${when.time}–${end}` : when.time}</bdi>
          <span>{momentWords(when)}</span>
        </p>
      ) : coming ? (
        <p className="plan-time">
          <bdi>{coming.time}</bdi>
          <span>
            {dateWords(coming.date)} · {occasion}
          </span>
        </p>
      ) : (
        <p className="plan-time">
          <span>
            {rest
              ? restWords(rest)
              : when && 'minutes' in when && 'field' in when
                ? stateWords(when)
                : 'המועד מוצג ביישום עצמו'}
          </span>
        </p>
      )}
      <ul>
        {steps.map(({ app, names, words }, index) => (
          <li key={index}>
            <strong>{words}</strong>
            {names.join() !== title && <small>{names.join(', ')}</small>}
            {index > 0 && app !== steps[0]!.app && <small>{appNames[app]}</small>}
          </li>
        ))}
        {rest && coming && <li data-condition="">{restWords(rest)}</li>}
        {only.map((condition, index) => (
          <li key={'only' + index} data-condition="">
            רק אם {conditionWords(condition)}
          </li>
        ))}
      </ul>
      <footer>
        <small>{over ? 'המועד עבר' : note ? notes[note] : !enabled && 'כבוי'}</small>
        {run && !over && (
          <button type="button" className="icon-button" title="הפעלה עכשיו" aria-label="הפעלה עכשיו" onClick={run}>
            <Icon name="play" />
          </button>
        )}
        {edit ? (
          <button type="button" className="icon-button" title="עריכה" aria-label="עריכה" onClick={edit}>
            <Icon name="edit" />
          </button>
        ) : (
          href && (
            <a className="icon-button" href={href} title="פתיחה ביישום" aria-label="פתיחה ביישום">
              <Icon name="external" />
            </a>
          )
        )}
        {remove && (
          <button type="button" className="icon-button" title="מחיקה" aria-label="מחיקה" onClick={remove}>
            <Icon name="trash" />
          </button>
        )}
      </footer>
    </article>
  );
}
