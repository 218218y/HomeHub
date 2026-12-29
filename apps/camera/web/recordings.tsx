// The recordings page: which cameras are watched, the time that all of them show, and what the page says about both.
// Every camera has a tile of its own in the grid (archive-workspace.tsx).
import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { Moment } from './archive-workspace.tsx';
import { flag, mountView } from './mounted-view.tsx';
import { SpeedMenu, underToolbar } from './recording-transport.tsx';
import { CameraTheme, ThemeToggle } from './theme.tsx';

type Choice = { id: string; name: string; checked: boolean; unavailable?: string | undefined };
type Room = { name: string; cameras: Choice[] };
type Hour = { start: number; label: string; availableAt?: number | undefined; event: boolean; selected: boolean };
type Actions = {
  camera: (id: string, checked: boolean) => void;
  /** The person changes the fields of the time. */
  edit: () => void;
  /** Watch the time that stands in the fields. */
  show: () => void;
  seek: (at: number) => void;
  togglePlayback: () => void;
  chooseSpeed: (rate: number) => void;
  refresh: () => void;
  toggleSidebar: () => void;
};
type ReviewView = {
  busy: boolean;
  refreshDisabled: boolean;
  /** Several cameras play on one clock. */
  transport: 'paused' | 'playing' | undefined;
  /** The speed of all the cameras that were not given one of their own. */
  speed: number;
  sidebar: boolean;
  /** Whether the list of cameras is open when the page is drawn, or when nothing is chosen. The person opens and closes it. */
  pickerOpen: boolean;
  rooms: Room[];
  /** How many cameras are watched. */
  count: number;
  message: string;
  notice: string;
  /**
   * The time that the page chose, for the fields. The number writes it again when the person changed them since. One
   * hour of the year comes twice, and `occurrence` says which of the two it is.
   */
  chosen: { revision: number; date: string; time: string; occurrence: number };
  /** The time in the fields comes twice. */
  twice: boolean;
  position: Moment | undefined;
  hours: Hour[];
  actions?: Actions;
};

const initialView: ReviewView = {
  busy: false,
  refreshDisabled: false,
  transport: undefined,
  speed: 1,
  sidebar: true,
  pickerOpen: false,
  rooms: [],
  count: 0,
  message: '',
  notice: '',
  chosen: { revision: 0, date: '', time: '', occurrence: 0 },
  twice: false,
  position: undefined,
  hours: [],
};

/** The page as the server sends it. Its script puts the working view in the same place. */
export function RecordingWorkspace() {
  return (
    <div id="recordings-page">
      <RecordingsPage {...initialView} />
    </div>
  );
}

export function mountRecordingsPage(element: HTMLElement, actions: Actions) {
  // The list may have been opened on the page of the server, before this script arrived.
  const pickerOpen = element.querySelector<HTMLDetailsElement>('.review-camera-picker')?.open ?? false;
  const { update } = mountView(element, RecordingsPage, { ...initialView, pickerOpen, actions });
  const part = <T extends HTMLElement>(selector: string) => {
    const found = element.querySelector<T>(selector);
    if (!found) throw new Error('The recordings page has no ' + selector);
    return found;
  };
  const date = part<HTMLInputElement>('#review-date');
  const time = part<HTMLInputElement>('#review-time');
  return {
    grid: part('.review-grid'),
    /** What stands in the fields now, also when the person did not send it. */
    fields: () => ({
      date: date.value,
      time: time.value,
      occurrence: Number(element.querySelector<HTMLSelectElement>('#review-occurrence')?.value ?? 0),
    }),
    update,
  };
}

function RecordingsPage(view: ReviewView) {
  const { actions } = view;
  return (
    <>
      <header className="sitebar">
        <div className="sitebar-inner">
          <a className="button" href="../">
            <Icon name="grid" />
            מצלמות
          </a>
          {actions ? <CameraTheme /> : <ThemeToggle />}
        </div>
      </header>
      <main className="review-main">
        <div className="review-heading">
          {/* The heading moves in once, with the page of the server. */}
          <h1 data-page-entry={flag(!actions)}>הקלטות מצלמות</h1>
          <Toolbar view={view} />
        </div>
        <div className="review-layout">
          <div className="review-stage">
            {view.rooms.length > 0 && !view.count && <NothingChosen />}
            <div
              className="review-grid"
              role="group"
              aria-label="חלוניות הקלטה"
              data-multiple={view.count > 1}
              data-many={flag(view.count > 4)}
            />
          </div>
          <aside
            className="review-navigation"
            id="review-navigation"
            aria-label="מצלמות וזמן צפייה"
            hidden={!view.sidebar}
          >
            <form
              id="review-time-form"
              onSubmit={event => {
                event.preventDefault();
                actions?.show();
              }}
            >
              <CameraPicker view={view} />
              <p id="review-selection-message" className="archive-status" role="status">
                {view.message}
              </p>
              <TimeFields view={view} />
              <button type="submit" className="button primary" id="review-show" disabled={!view.count}>
                <Icon name="play" />
                הצג בשעה שנבחרה
              </button>
            </form>
            <p id="review-catalog-notice" className="archive-status" role="status">
              {view.notice}
            </p>
            <div className="review-position">
              <span>זמן צפייה</span>
              <time id="review-position" dir="ltr" dateTime={view.position?.iso}>
                {view.position?.text ?? '—'}
              </time>
            </div>
            <Hours view={view} />
          </aside>
        </div>
      </main>
    </>
  );
}

function NothingChosen() {
  return (
    <div className="review-empty">
      <Icon name="sd-card" />
      <h2>אילו מצלמות להציג?</h2>
      <p>סמנו ברשימה מצלמה אחת או יותר. מצלמות שנבחרו יחד מתנגנות באותה שעה.</p>
    </div>
  );
}

function Toolbar({ view: { busy, refreshDisabled, transport, speed, sidebar, actions } }: { view: ReviewView }) {
  const sidebarLabel = sidebar ? 'קפל סרגל בחירה' : 'פתח סרגל בחירה';
  return (
    <div id="review-toolbar">
      <button
        type="button"
        className="button review-refresh"
        id="review-refresh"
        disabled={refreshDisabled}
        aria-busy={busy || undefined}
        onClick={actions?.refresh}
      >
        <Icon name="refresh" />
        <span>{busy ? 'מרענן הקלטות…' : 'רענן הקלטות'}</span>
      </button>
      <button
        type="button"
        className="button"
        id="review-transport"
        hidden={!transport}
        onClick={actions?.togglePlayback}
      >
        <Icon name={transport === 'paused' ? 'play' : 'pause'} />
        <span>{transport === 'paused' ? 'נגן הכול' : 'השהה הכול'}</span>
      </button>
      <SpeedMenu
        view={{ controls: transport !== undefined, speed, fast: true }}
        className="button review-speed"
        label="מהירות כל המצלמות"
        title="מהירות כל המצלמות, מלבד מצלמה שנבחרה לה מהירות משלה"
        place={underToolbar}
        choose={rate => actions?.chooseSpeed(rate)}
      >
        מהירות
      </SpeedMenu>
      <button
        type="button"
        className="button review-sidebar-toggle"
        id="review-sidebar-toggle"
        aria-controls="review-navigation"
        aria-expanded={sidebar}
        title={sidebarLabel}
        onClick={actions?.toggleSidebar}
      >
        <Icon name="review-sidebar" />
        <span>{sidebarLabel}</span>
      </button>
    </div>
  );
}

function CameraPicker({ view: { rooms, count, pickerOpen, actions } }: { view: ReviewView }) {
  return (
    <details className="review-camera-picker" open={pickerOpen}>
      <summary>
        <span>מצלמות</span>
        <span id="review-camera-count">
          {actions && (!count ? 'בחרו מצלמות' : count === 1 ? 'אחת נבחרה' : count + ' נבחרו')}
        </span>
        <Icon name="chevron-left" />
      </summary>
      <div id="review-camera" role="group" aria-label="מצלמות לצפייה">
        {rooms.map(room => (
          <fieldset key={room.name}>
            <legend>{room.name || (rooms.length > 1 ? 'ללא חדר' : 'מצלמות זמינות')}</legend>
            {room.cameras.map(camera => (
              <label key={camera.id} title={camera.unavailable}>
                <input
                  type="checkbox"
                  value={camera.id}
                  checked={camera.checked}
                  disabled={!camera.checked && !!camera.unavailable}
                  onChange={event => actions?.camera(camera.id, event.currentTarget.checked)}
                />
                <span dir="auto">{camera.name}</span>
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      <p className="review-camera-limit">אפשר לבחור כמה מצלמות, עדשה אחת מכל מצלמה</p>
    </details>
  );
}

/** The person writes in the fields freely, and the page reads them when it needs the time. */
function TimeFields({ view: { chosen, twice, count, actions } }: { view: ReviewView }) {
  const date = useRef<HTMLInputElement>(null);
  const time = useRef<HTMLInputElement>(null);
  const occurrence = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (date.current) date.current.value = chosen.date;
    if (time.current) time.current.value = chosen.time;
    if (occurrence.current) occurrence.current.value = String(chosen.occurrence);
  }, [chosen]);
  return (
    <>
      <div className="review-date-time" onInput={actions?.edit}>
        <label>
          תאריך
          <input ref={date} type="date" id="review-date" required disabled={!count} />
        </label>
        <label>
          שעה
          <input ref={time} type="time" id="review-time" step="1" required disabled={!count} />
        </label>
      </div>
      {twice && (
        <label id="review-occurrence-field">
          מופע השעה
          <select ref={occurrence} id="review-occurrence" onInput={actions?.edit}>
            <option value="0">המופע הראשון (שעון קיץ)</option>
            <option value="1">המופע השני (שעון חורף)</option>
          </select>
        </label>
      )}
    </>
  );
}

function Hours({ view: { hours, actions } }: { view: ReviewView }) {
  return (
    <section id="review-available" className="archive-time" hidden={!hours.length}>
      <div className="archive-time-header">
        <h3>שעות עם הקלטות</h3>
      </div>
      <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות">
        {hours.map(({ start, label, availableAt, event, selected }) => (
          <button
            key={start}
            type="button"
            disabled={availableAt === undefined}
            data-event={flag(event)}
            aria-pressed={selected}
            onClick={() => {
              if (availableAt !== undefined) actions?.seek(availableAt);
            }}
          >
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}
