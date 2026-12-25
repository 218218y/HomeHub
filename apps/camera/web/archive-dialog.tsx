// The window of the recordings on the live page: the player, and beside it the day, the hour and the recording to watch.
import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { Hour, PickerActions, PickerView } from '../public/archive-dialog.js';
import { flag, mountView } from './mounted-view.tsx';

type Props = { view: PickerView; actions: PickerActions };

const dateLabel = new Intl.DateTimeFormat('he-IL', { dateStyle: 'long', timeZone: 'UTC' });
const monthLabel = new Intl.DateTimeFormat('he-IL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const secondsLabel = new Intl.NumberFormat('he-IL', { style: 'unit', unit: 'second', unitDisplay: 'short' });
const timeLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', timeStyle: 'medium' });
/** A day of the calendar, without an hour. */
const noon = (day: string) => new Date(day + 'T12:00:00Z');

export function mountArchiveDialog(container: Element, initial: PickerView, actions: PickerActions) {
  const { update } = mountView(container, ArchiveDialog, { ...initial, actions });
  const part = <T extends HTMLElement>(selector: string) => {
    const found = container.querySelector<T>(selector);
    if (!found) throw new Error('The window of the recordings has no ' + selector);
    return found;
  };
  return {
    dialog: part<HTMLDialogElement>('.archive-dialog'),
    /** The place that the window keeps for the player. */
    player: part('.archive-playback'),
    /** For moving the focus. */
    button: (name: 'close' | 'date') => part('.archive-' + name),
    update: (patch: Partial<PickerView>) => update(patch),
  };
}

function ArchiveDialog({ actions, ...view }: PickerView & { actions: PickerActions }) {
  return (
    <dialog
      className="archive-dialog"
      id="camera-archive"
      aria-labelledby="archive-title"
      onCancel={event => {
        event.preventDefault();
        actions.cancel();
      }}
    >
      <header className="archive-header">
        <span className="archive-icon">
          <Icon name="sd-card" />
        </span>
        <div className="archive-heading">
          <h2 id="archive-title">הקלטות מכרטיס הזיכרון</h2>
          <p id="archive-camera" dir="auto">
            {view.camera}
          </p>
        </div>
        <button type="button" className="icon-button archive-close" aria-label="סגירת הקלטות" onClick={actions.close}>
          <Icon name="close" />
        </button>
      </header>
      <div className="archive-body">
        <section className="archive-playback" aria-label="נגן הקלטות" />
        <section className="archive-picker" aria-label="בחירת הקלטה">
          <Days view={view} actions={actions} />
          <div id="archive-calendar" className="archive-calendar" hidden={!view.month}>
            {view.month && <Calendar month={view.month} view={view} actions={actions} />}
          </div>
          <Hours view={view} actions={actions} />
          <Events view={view} actions={actions} />
          <p className="archive-status" role="status">
            {view.status}
          </p>
          <Recordings key={view.hour} view={view} actions={actions} />
        </section>
      </div>
    </dialog>
  );
}

function Days({ view: { day, days, busy, month }, actions }: Props) {
  const index = day === undefined ? -1 : days.indexOf(day);
  const older = index < 0 ? undefined : days[index + 1];
  const newer = days[index - 1];
  return (
    <div className="archive-filters">
      <div className="archive-date-controls">
        <button
          type="button"
          className="icon-button archive-older"
          title="יום הקלטה קודם"
          aria-label="יום הקלטה קודם"
          disabled={busy || !older}
          onClick={() => older && actions.day(older)}
        >
          <Icon name="chevron-right" />
        </button>
        <button
          type="button"
          className="button archive-date"
          aria-controls="archive-calendar"
          aria-expanded={!!month}
          disabled={busy || index < 0}
          onClick={actions.calendar}
        >
          <Icon name="calendar" />
          <span>{day ? dateLabel.format(noon(day)) : 'תאריך'}</span>
        </button>
        <button
          type="button"
          className="icon-button archive-newer"
          title="יום הקלטה הבא"
          aria-label="יום הקלטה הבא"
          disabled={busy || !newer}
          onClick={() => newer && actions.day(newer)}
        >
          <Icon name="chevron-left" />
        </button>
      </div>
      <button
        type="button"
        className="icon-button archive-refresh"
        aria-label="רענון הקלטות"
        title="רענון הקלטות"
        disabled={busy}
        onClick={actions.refresh}
      >
        <Icon name="refresh" />
      </button>
    </div>
  );
}

/** One month. Only the days with recordings can be chosen. */
function Calendar({ month, view: { day, days, eventDays }, actions }: Props & { month: string }) {
  const grid = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    grid.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  }, []);
  const [year = 0, number = 0] = month.split('-').map(Number);
  const first = new Date(Date.UTC(year, number - 1, 1));
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const newest = days[0]?.slice(0, 7);
  const oldest = days.at(-1)?.slice(0, 7);
  return (
    <>
      <div className="calendar-nav">
        <button
          type="button"
          className="icon-button calendar-older"
          aria-label="חודש קודם"
          disabled={!oldest || month <= oldest}
          onClick={() => actions.month(-1)}
        >
          <Icon name="chevron-right" />
        </button>
        <strong className="calendar-month" aria-live="polite">
          {monthLabel.format(first)}
        </strong>
        <button
          type="button"
          className="icon-button calendar-newer"
          aria-label="חודש הבא"
          disabled={!newest || month >= newest}
          onClick={() => actions.month(1)}
        >
          <Icon name="chevron-left" />
        </button>
      </div>
      <div className="calendar-week" aria-hidden="true">
        {['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'].map(name => (
          <span key={name}>{name}</span>
        ))}
      </div>
      <div ref={grid} className="calendar-days" role="group" aria-label="בחירת יום הקלטה">
        {Array.from({ length }, (_, index) => {
          const date = month + '-' + String(index + 1).padStart(2, '0');
          return (
            <button
              key={date}
              type="button"
              data-date={date}
              data-event={flag(eventDays.includes(date))}
              data-weekday={index ? undefined : first.getUTCDay()}
              aria-label={dateLabel.format(noon(date))}
              aria-pressed={date === day}
              disabled={!days.includes(date)}
              onClick={() => actions.day(date)}
            >
              {index + 1}
            </button>
          );
        })}
      </div>
    </>
  );
}

function Hours({ view: { hours, hour, events, eventsOnly }, actions }: Props) {
  const chosen = hours.find(({ start }) => start === hour);
  return (
    <>
      <div className="archive-time" hidden={!hours.length}>
        <div className="archive-time-header">
          <h3>שעת הקלטה</h3>
          <button
            type="button"
            className="button archive-events"
            aria-pressed={eventsOnly}
            hidden={!events.any}
            onClick={actions.eventsOnly}
          >
            <Icon name="event" />
            אירועים בלבד
          </button>
        </div>
        <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות">
          {hours.map(({ start, label, event, clips }) => (
            <button
              key={start}
              type="button"
              data-hour={start}
              data-event={flag(event)}
              aria-label={'הקלטות משעה ' + label}
              aria-pressed={start === hour}
              disabled={!clips.length}
              onClick={() => actions.hour(start)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="archive-list-heading" hidden={!chosen}>
        <h3>הקלטות</h3>
        <span className="archive-hour" dir="ltr">
          {chosen && hourRange(chosen)}
        </span>
      </div>
    </>
  );
}

const hourRange = ({ label, end }: Hour) => label + '–' + timeLabel.format(end * 1000).slice(0, 5);

function Events({ view: { events }, actions }: Props) {
  const { any, earlier, later } = events;
  return (
    <div className="archive-event-nav" role="group" aria-label="דילוג בין אירועים" hidden={!any && !earlier && !later}>
      <button
        type="button"
        className="button archive-event-older"
        disabled={!earlier}
        onClick={() => actions.event(-1)}
      >
        <Icon name="chevron-right" />
        אירוע קודם
      </button>
      <button type="button" className="button archive-event-newer" disabled={!later} onClick={() => actions.event(1)}>
        אירוע הבא
        <Icon name="chevron-left" />
      </button>
    </div>
  );
}

/** The recordings of the chosen hour, the last one first. Another hour starts from the top of the list again. */
function Recordings({ view: { hours, hour, selected }, actions }: Props) {
  const clips = hours.find(({ start }) => start === hour)?.clips ?? [];
  return (
    <ul className="archive-list" aria-label="הקלטות בשעה שנבחרה">
      {clips.toReversed().map(({ clip, at }) => (
        <li key={clip.start + ':' + clip.duration} data-event={flag(!!clip.event)}>
          <button
            type="button"
            data-start={clip.start}
            aria-pressed={clip.start === selected}
            onClick={() => actions.clip(clip, at)}
          >
            <time dir="ltr" dateTime={new Date(clip.start * 1000).toISOString()}>
              {timeLabel.format(clip.start * 1000)}
            </time>
            <span>{secondsLabel.format(clip.duration) + (clip.event ? ' · אירוע' : '')}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
