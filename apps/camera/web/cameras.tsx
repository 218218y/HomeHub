// The live page: its toolbar, its rooms and its messages. The cards of the cameras stand in its grid, each with
// a view of its own (camera-card.tsx), so that a card can move without interrupting its picture.
import type { RefObject } from 'react';
import { FloatingNotice, NoticeStack } from '../../../shared/ui/react/FloatingNotice.tsx';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { localShortcutSettings } from '../../../shared/ui/home-shortcuts.js';
import { ArchiveOverlay, ArchiveSurface, ArchiveTimePreview } from './archive-player.tsx';
import { ArchiveDialog } from './archive-dialog.tsx';
import {
  CameraColumns,
  CameraSettings,
  closeSettings,
  initialSettings,
  type Settings,
  type SettingsActions,
} from './camera-settings.tsx';
import { mountView } from './mounted-view.tsx';
import { CameraTheme, ThemeToggle } from './theme.tsx';

type Actions = SettingsActions & {
  room: (name: string) => void;
  startAll: () => void;
  stopAll: () => void;
  refresh: () => void;
  leaveFocus: () => void;
  moveFocus: (offset: number) => void;
  retryDirect: () => void;
};
type LiveView = Settings & {
  /** The rooms to choose from. Without a list of cameras there is nothing to choose. */
  rooms: string[] | undefined;
  room: string;
  startDisabled: boolean;
  stopDisabled: boolean;
  refreshing: boolean;
  /** One camera is alone on the page. */
  focused: boolean;
  previousDisabled: boolean;
  nextDisabled: boolean;
  directRetry: boolean;
  /** What the page says instead of cameras. */
  empty: { title: string; detail: string; retry: boolean } | undefined;
  /** What is wrong with the list of cameras now. The page keeps it until it is acknowledged. */
  issue: string;
  /** For people who do not see the change. The number makes it heard again when the words are the same. */
  announcement: { id: number; text: string };
  actions?: Actions;
  settingsMenu?: RefObject<HTMLDetailsElement | null>;
};

const initialView: LiveView = {
  ...initialSettings,
  rooms: undefined,
  room: '',
  startDisabled: true,
  stopDisabled: true,
  refreshing: false,
  focused: false,
  previousDisabled: true,
  nextDisabled: true,
  directRetry: false,
  empty: { title: 'מכין את תצוגת המצלמות', detail: '', retry: false },
  issue: '',
  announcement: { id: 0, text: '' },
};

/** The page as the server sends it. Its script puts the working view in the same place. */
export function LiveWorkspace() {
  return (
    <>
      <div id="live-page">
        <LivePage {...initialView} />
      </div>
      <div id="camera-account-controls" />
      <div id="camera-edit-controls" />
      <div id="camera-device-controls" />
      <div id="camera-power-controls" />
      <ArchiveDialog />
      <template id="camera-archive-template">
        <ArchiveSurface embedded />
        <ArchiveTimePreview />
        <ArchiveOverlay embedded />
      </template>
    </>
  );
}

export function mountLivePage(element: HTMLElement, initial: Partial<LiveView>) {
  const settingsMenu: RefObject<HTMLDetailsElement | null> = { current: null };
  const { update } = mountView(element, LivePage, {
    ...initialView,
    shortcutsAvailable: localShortcutSettings(),
    ...initial,
    settingsMenu,
  });
  return { update, closeSettings: (focus = false) => closeSettings(settingsMenu.current, focus) };
}

function LivePage(view: LiveView) {
  const { actions, editing, focused, empty, announcement } = view;
  return (
    <>
      <SiteBar view={view} />
      <main className="cameras-main">
        <h1 className="sr-only">מצלמות</h1>
        <div id="reorder-hint" className="workspace-note" hidden={!editing || focused}>
          <span id="edit-camera-guide" hidden={!view.canControl}>
            לחצו על שם כדי לערוך אותו.{' '}
          </span>
          לחצו לחיצה ארוכה על תמונת המצלמה, גררו ושחררו מעל החלונית המסומנת, או שנו את הסדר בעזרת החצים.
        </div>
        <FocusBar view={view} />
        <section
          className={['camera-grid', editing && 'is-editing', focused && 'is-focused'].filter(Boolean).join(' ')}
          id="camera-grid"
          aria-label="תצוגת מצלמות"
          data-columns={view.columns}
        />
        {empty && (
          <div className="empty-state" id="empty">
            <span className="empty-icon">
              <Icon name="camera" />
            </span>
            <h2 id="empty-title">{empty.title}</h2>
            <p id="empty-detail">{empty.detail}</p>
            <button type="button" className="button" id="try-again" hidden={!empty.retry} onClick={actions?.refresh}>
              נסה שוב
            </button>
          </div>
        )}
        <p className="sr-only" id="layout-announcement" aria-live="polite">
          <span key={announcement.id}>{announcement.text}</span>
        </p>
      </main>
      <NoticeStack id="catalog-status">
        <FloatingNotice kind="warning" message={view.issue} ackLabel="אישור הודעה" />
      </NoticeStack>
    </>
  );
}

function SiteBar({ view }: { view: LiveView }) {
  const { actions, rooms } = view;
  return (
    <header className="sitebar">
      <div className="sitebar-inner camera-sitebar">
        <a className="brand-mark" href="/" aria-label="דף הבית" title="דף הבית">
          <Icon name="home" />
        </a>
        <nav id="camera-room-filter" className="camera-rooms" aria-label="חדרי מצלמות" hidden={!rooms}>
          {rooms &&
            ['', ...rooms].map(room => (
              <button
                key={room}
                type="button"
                className="camera-room-tab"
                data-room={room}
                dir="auto"
                aria-pressed={room === view.room}
                onClick={() => actions?.room(room)}
              >
                {room || 'הכל'}
              </button>
            ))}
        </nav>
        <div className="toolbar" role="group" aria-label="בקרי מצלמות">
          <a
            className="icon-button toolbar-icon"
            id="open-recordings"
            href="recordings/"
            aria-label="הקלטות"
            title="הקלטות"
          >
            <Icon name="sd-card" />
          </a>
          <button
            type="button"
            className="icon-button toolbar-icon"
            id="start-all"
            aria-label="נגן הכול"
            title="הפעל את כל הערוצים הזמינים"
            disabled={view.startDisabled}
            onClick={actions?.startAll}
          >
            <Icon name="play" />
          </button>
          <button
            type="button"
            className="icon-button toolbar-icon"
            id="stop-all"
            aria-label="עצור הכול"
            title="עצור הכול"
            disabled={view.stopDisabled}
            onClick={actions?.stopAll}
          >
            <Icon name="stop" />
          </button>
          <span className="toolbar-divider" aria-hidden="true"></span>
          <CameraColumns value={view.columns} change={actions?.columns} />
          <button
            type="button"
            className="icon-button toolbar-icon"
            id="refresh"
            aria-label="רענון רשימת מצלמות"
            title="רענון רשימת מצלמות"
            disabled={view.refreshing}
            onClick={actions?.refresh}
          >
            <Icon name="refresh" />
          </button>
          <CameraSettings state={view} actions={actions} dialog={view.settingsMenu} />
          {actions ? <CameraTheme /> : <ThemeToggle />}
        </div>
      </div>
    </header>
  );
}

function FocusBar({ view }: { view: LiveView }) {
  const { actions } = view;
  return (
    <div id="focus-bar" className="focus-bar" hidden={!view.focused}>
      <button type="button" className="button" id="leave-focus" onClick={actions?.leaveFocus}>
        <Icon name="grid" />
        חזרה לכל המצלמות
      </button>
      <button
        type="button"
        className="icon-button"
        id="focus-previous"
        aria-label="מצלמה קודמת"
        title="מצלמה קודמת"
        disabled={view.previousDisabled}
        onClick={() => actions?.moveFocus(-1)}
      >
        ‹
      </button>
      <button
        type="button"
        className="icon-button"
        id="focus-next"
        aria-label="מצלמה הבאה"
        title="מצלמה הבאה"
        disabled={view.nextDisabled}
        onClick={() => actions?.moveFocus(1)}
      >
        ›
      </button>
      <button
        type="button"
        className="button"
        id="retry-direct"
        hidden={!view.directRetry}
        onClick={actions?.retryDirect}
      >
        חבר שליטה בכיוון
      </button>
    </div>
  );
}
