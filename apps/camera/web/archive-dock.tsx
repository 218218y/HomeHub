// The recordings of a camera on its own card: a ruler of the day and one row of commands under the live picture. The
// card can be small, so everything else is said and offered in a panel that opens from the row.
import { useRef, type RefObject } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { WorkspaceView } from '../public/archive-view.js';
import type { DockActions, DockView } from '../public/camera-card-review.js';
import { EventPanel } from './archive-events.tsx';
import { ArchiveMenu } from './archive-menu.tsx';
import { LocalRecordingNote, Notice } from './archive-messages.tsx';
import { Rail, TimelineDates } from './archive-timeline-view.tsx';
import { flag } from './mounted-view.tsx';
import { PlayerMessage } from './recording-transport.tsx';

export function CardDock({
  id,
  view,
  dock,
  dockActions,
}: {
  id: string;
  view: WorkspaceView;
  dock: DockView;
  dockActions: DockActions;
}) {
  const { notice, player, menu, actions } = view;
  const information = useRef<HTMLElement>(null);
  return (
    <div
      id={id}
      className="archive-overlay camera-archive-dock"
      data-catalog-ready={flag(dock.ready)}
      data-catalog-working={flag(dock.working)}
      hidden={!dock.shown}
      inert={view.folded}
    >
      <button
        type="button"
        className="camera-archive-alert"
        title={notice.text}
        hidden={!notice.important || !notice.text}
        onClick={() => {
          actions?.menu('information');
          information.current?.focus({ preventScroll: true });
        }}
      >
        {notice.text}
      </button>
      <span className="sr-only camera-archive-announcement" role="status" aria-live="polite">
        {notice.text || player.message}
      </span>
      <div className="camera-archive-actions">
        <PhaseButtons dock={dock} actions={dockActions} />
        <TimelineDates compact />
        <span className="camera-archive-mode" role="status" title={dock.mode}>
          {dock.mode}
        </span>
        <EventPanel events={view.events} menu={menu} open={actions?.menu} choose={actions?.event} compact />
        <button
          type="button"
          className="button archive-gap-next"
          aria-label="המשך להקלטה הבאה"
          title="המשך להקלטה הבאה"
          hidden={!view.later}
          onClick={actions?.later}
        >
          <Icon name="chevron-right" />
        </button>
        <Information view={view} dock={dock} actions={dockActions} button={information} />
      </div>
      <Rail shown={view.rail} />
    </div>
  );
}

/** Reading the list of the recordings while the picture is live, and the way back to the live picture. */
function PhaseButtons({ dock: { phase, ready, working }, actions }: { dock: DockView; actions: DockActions }) {
  const label = working ? 'טוען הקלטות…' : ready ? 'רענן הקלטות' : 'טען הקלטות';
  return (
    <>
      <button
        type="button"
        className="button camera-archive-load"
        aria-label={label}
        title={label}
        hidden={phase !== 'live' && phase !== 'catalog'}
        disabled={working}
        onClick={actions.load}
      >
        <Icon name="refresh" />
        <span>{label}</span>
      </button>
      <button
        type="button"
        className="button camera-archive-return"
        aria-label="חזרה לשידור חי"
        title="חזרה לשידור חי"
        hidden={phase === 'live'}
        onClick={actions.returnLive}
      >
        <Icon name="camera" />
      </button>
    </>
  );
}

const informationLabel = 'פרטי הקלטות ואפשרויות נוספות';

function Information({
  view,
  dock,
  actions,
  button,
}: {
  view: WorkspaceView;
  dock: DockView;
  actions: DockActions;
  button: RefObject<HTMLElement | null>;
}) {
  const { notice, player } = view;
  const message = notice.text || player.message;
  return (
    <ArchiveMenu
      name="information"
      open={view.menu === 'information'}
      choose={view.actions?.menu}
      className="camera-archive-information"
      panelClass="camera-archive-popover"
      button={{
        ref: button,
        className: 'icon-button',
        label: informationLabel,
        title: message ? informationLabel + ' · ' + message : informationLabel,
        face: (
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v6M12 7h.01" />
          </svg>
        ),
      }}
    >
      <strong>הקלטות מכרטיס הזיכרון</strong>
      <time className="camera-archive-live-clock" aria-label="שעת השידור החי" dir="ltr" hidden={!dock.clock}>
        {dock.clock}
      </time>
      <span className="camera-archive-catalog-info">{dock.catalog}</span>
      <LocalRecordingNote remote={view.remote} />
      <PlayerMessage view={player} className="archive-player-status" recover={() => view.actions?.player.recover()} />
      <Notice notice={notice} />
      {dock.shown && dock.phase === 'live' && <OtherDay day={dock.day} choose={actions.day} />}
      <button
        type="button"
        className="button camera-archive-browse"
        hidden={dock.phase !== 'live' || view.full}
        onClick={actions.browse}
      >
        רשימת קטעים
      </button>
    </ArchiveMenu>
  );
}

/** Which day the ruler shows, also one that is far from the days in the list beside it. */
function OtherDay({ day, choose }: { day: string; choose: (day: string) => void }) {
  const details = useRef<HTMLDetailsElement>(null);
  return (
    <details ref={details} className="camera-archive-calendar">
      <summary className="button" aria-label="בחירת יום אחר" title="בחירת יום אחר">
        <Icon name="calendar" />
        בחירת יום אחר
      </summary>
      <label>
        יום הקלטה{' '}
        <input
          className="camera-archive-date"
          type="date"
          value={day}
          onChange={event => {
            if (details.current) details.current.open = false;
            choose(event.currentTarget.value);
          }}
        />
      </label>
    </details>
  );
}
