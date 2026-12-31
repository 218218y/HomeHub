// The card of one camera: its picture, its controls and what it says. The page modules send what changed, and
// play the picture and the recordings inside the elements that the card hands out.
import { createRef, type ComponentProps, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { RecordingView } from '../public/live-recording.js';
import type { TalkView } from '../public/live-talk.js';
import { cardTimeline } from './archive-workspace.tsx';
import { CameraAngles, type AngleActions, type AnglesView } from './camera-angles.tsx';
import { LiveQualityControls, type Profile, type Quality } from './live-quality.tsx';
import { flag, mountView } from './mounted-view.tsx';
import { MovementPad, type Direction } from './movement-pad.tsx';
import { RecordButton, RecordingStatus } from './recording-controls.tsx';
import { TalkButton, TalkStatus } from './talk-controls.tsx';

/** What a card has from its first moment. */
type Identity = {
  id: string;
  name: string;
  room: string;
  /** Another room was chosen, or another camera is alone on the page. */
  hidden: boolean;
  canControl: boolean;
  talk: TalkView;
  recording: RecordingView;
};
type CardView = Identity & {
  state: 'off' | 'error' | 'live' | 'loading' | 'waiting' | 'idle';
  status: string;
  engine: 'xiaomi' | 'go2rtc';
  engineText: string;
  /** The person asked for the picture. */
  wanted: boolean;
  /** The picture stands, although it should be moving. */
  interrupted: boolean;
  /** The list of cameras did not confirm this camera yet. */
  catalogPending: boolean;
  /** The camera has recordings to look at. */
  recordings: boolean;
  /** Whether their timeline is open, once the card has one. */
  timelineOpen: boolean | undefined;
  menuOpen: boolean;
  settings: boolean;
  large: boolean;
  sizeHidden: boolean;
  fullscreen: boolean;
  fullscreenDisabled: boolean;
  focusHidden: boolean;
  previousDisabled: boolean;
  nextDisabled: boolean;
  playing: boolean;
  playDisabled: boolean;
  /** What another try would do, when there is something to try again. */
  retry: string | undefined;
  /** What changing the engine of the whole camera would do, when it can be changed here. */
  groupEngine: string | undefined;
  sound: 'on' | 'off' | 'blocked' | undefined;
  soundDisabled: boolean;
  talkAvailable: boolean;
  talkDisabled: boolean;
  /** The camera has to be alone on the page before a conversation. */
  talkOpensCamera: boolean;
  movement: { disabled: boolean; busy: boolean; status: string } | undefined;
  angles: AnglesView;
  quality: Quality;
  qualityChoice: Profile;
};
type Actions = {
  /** The pointer came to the edge where the timeline of the recordings waits. */
  approachTimeline: () => void;
  toggleTimeline: () => void;
  edit: () => void;
  menu: () => void;
  settings: () => void;
  size: () => void;
  fullscreen: () => void;
  focus: () => void;
  reorder: (offset: number) => void;
  play: () => void;
  retry: () => void;
  switchEngine: () => void;
  quality: (value: Profile) => void;
  sound: () => void;
  talk: () => void;
  record: () => void;
  download: () => void;
  press: (direction: Direction) => void;
  release: () => void;
  angles: AngleActions;
};
type CardProps = CardView & { grid: Element; card: RefObject<HTMLElement | null>; actions: Actions };

/** Before anything is known of the camera. */
const unread: Omit<CardView, keyof Identity> = {
  state: 'idle',
  status: '',
  engine: 'go2rtc',
  engineText: '',
  wanted: false,
  interrupted: false,
  catalogPending: false,
  recordings: false,
  timelineOpen: undefined,
  menuOpen: false,
  settings: false,
  large: false,
  sizeHidden: false,
  fullscreen: false,
  fullscreenDisabled: false,
  focusHidden: false,
  previousDisabled: false,
  nextDisabled: false,
  playing: false,
  playDisabled: false,
  retry: undefined,
  groupEngine: undefined,
  sound: undefined,
  soundDisabled: false,
  talkAvailable: false,
  talkDisabled: false,
  talkOpensCamera: false,
  movement: undefined,
  angles: { list: undefined, here: undefined, going: undefined, busy: false, status: '' },
  quality: {},
  qualityChoice: 'auto',
};

export function mountCameraCard(grid: Element, identity: Identity, actions: Actions) {
  const element = createRef<HTMLElement>();
  const { update, dispose } = mountView(document.createElement('div'), CameraCard, {
    ...unread,
    ...identity,
    grid,
    card: element,
    actions,
  });
  const part = <T extends HTMLElement>(selector: string) => {
    const found = element.current?.querySelector<T>(selector);
    if (!found) throw new Error('The card of a camera has no ' + selector);
    return found;
  };
  const screen = part('.tile-screen');
  return {
    card: screen.parentElement as HTMLElement,
    screen,
    layer: part('.video-layer'),
    timeline: part('.archive-timeline-trigger'),
    /** For moving the focus. What a button does and shows belongs to the card. */
    button: (action: 'more' | 'focus' | 'fullscreen' | 'previous' | 'next') =>
      part<HTMLButtonElement>(`[data-action="${action}"]`),
    closeQuality: () => screen.querySelector<HTMLElement>('.tile-quality-menu:popover-open')?.hidePopover(),
    update,
    dispose,
  };
}

/** The card stands directly in the grid, where the layout and the reordering move it. */
function CameraCard(view: CardProps) {
  const { actions, quality } = view;
  return createPortal(
    <article
      ref={view.card}
      className="camera-card"
      aria-label={view.name}
      data-id={view.id}
      data-room={view.room}
      data-state={view.state}
      data-size={view.large ? 'large' : 'regular'}
      data-engine={view.engine}
      data-wanted={flag(view.wanted)}
      data-interrupted={flag(view.interrupted)}
      data-catalog-pending={flag(view.catalogPending)}
      hidden={view.hidden}
    >
      <button
        type="button"
        className="archive-timeline-trigger"
        aria-label="ציר הקלטות"
        aria-expanded={view.timelineOpen ?? false}
        aria-controls={view.timelineOpen === undefined ? undefined : cardTimeline(view.id)}
        hidden={!view.recordings}
        onPointerEnter={event => {
          if (event.pointerType === 'mouse') actions.approachTimeline();
        }}
        onClick={actions.toggleTimeline}
      />
      <div
        className="tile-screen"
        onDoubleClick={event => {
          const ownUse = 'button, .ptz-controls, .tile-quality, .archive-overlay';
          if (event.target instanceof Element && event.target.closest(ownUse)) return;
          event.preventDefault();
          actions.fullscreen();
        }}
      >
        <div className="video-layer" />
        <CameraName view={view} />
        <div className="tile-quality" data-no-reorder="" hidden={!quality.available && !quality.dimensions}>
          <LiveQualityControls quality={quality} value={view.qualityChoice} choose={actions.quality} />
        </div>
        <CornerButtons view={view} />
        <OrderButtons view={view} />
        <SoundButtons view={view} />
        <RecordingStatus view={view.recording} download={actions.download} />
        <div className="tile-screen-status">
          <span className="status-text" role="status">
            {view.status}
          </span>
          <span className="engine-label" dir="auto">
            {view.engineText}
          </span>
        </div>
        <TalkStatus view={view.talk} />
        <PlaybackButtons view={view} />
        {view.movement && (
          <>
            <MovementPad {...view.movement} press={actions.press} release={actions.release} />
            <CameraAngles
              view={view.angles}
              camera={view.name}
              disabled={view.movement.disabled}
              actions={actions.angles}
            />
          </>
        )}
      </div>
    </article>,
    view.grid,
  );
}

function CameraName({ view: { name, canControl, catalogPending, actions } }: { view: CardProps }) {
  const label = canControl ? 'עריכת שם וחדר' : undefined;
  return (
    <h2 className="tile-name">
      <button
        type="button"
        data-action="edit"
        dir="auto"
        title={label}
        aria-label={label && `${label} – ${name}`}
        aria-haspopup={canControl ? 'dialog' : undefined}
        disabled={!canControl || catalogPending}
        onClick={actions.edit}
      >
        {name}
      </button>
    </h2>
  );
}

function TileButton({
  action,
  camera,
  label,
  icon,
  className = '',
  ...button
}: { action: string; camera: string; label: string; icon: string } & ComponentProps<'button'>) {
  return (
    <button
      type="button"
      className={('tile-button ' + className).trimEnd()}
      data-action={action}
      title={label}
      aria-label={`${label} – ${camera}`}
      {...button}
    >
      <Icon name={icon} />
    </button>
  );
}

function CornerButtons({ view }: { view: CardProps }) {
  const { id, name, large, fullscreen, menuOpen, actions } = view;
  const menu = 'camera-actions-' + id;
  return (
    <div className="tile-action-stack" data-no-reorder="">
      <TileButton
        action="more"
        camera={name}
        label="פעולות מצלמה"
        icon="more-vertical"
        className="action-more"
        aria-expanded={menuOpen}
        aria-controls={menu}
        onClick={actions.menu}
      />
      <div id={menu} className="tile-actions" role="group" aria-label="פעולות מצלמה" hidden={!menuOpen}>
        <TileButton
          action="settings"
          camera={name}
          label="הגדרות"
          icon="settings"
          aria-haspopup="dialog"
          hidden={!view.settings}
          onClick={actions.settings}
        />
        <TileButton
          action="size"
          camera={name}
          label={large ? 'הקטן חלון' : 'הגדל חלון'}
          icon={large ? 'narrow' : 'widen'}
          className="action-size"
          aria-pressed={large}
          hidden={view.sizeHidden}
          onClick={actions.size}
        />
        <RecordButton view={view.recording} press={actions.record} />
      </div>
      <TileButton
        action="fullscreen"
        camera={name}
        label={fullscreen ? 'צא ממסך מלא' : 'מסך מלא'}
        icon={fullscreen ? 'contract-diagonal' : 'expand-diagonal'}
        className="action-fullscreen"
        disabled={view.fullscreenDisabled}
        onClick={actions.fullscreen}
      />
    </div>
  );
}

function OrderButtons({ view: { name, previousDisabled, nextDisabled, actions } }: { view: CardProps }) {
  return (
    <div className="order-actions" role="group" aria-label="סידור מצלמה">
      <TileButton
        action="previous"
        camera={name}
        label="הזז לפני המצלמה הקודמת"
        icon="up"
        disabled={previousDisabled}
        onClick={() => actions.reorder(-1)}
      />
      <TileButton
        action="next"
        camera={name}
        label="הזז אחרי המצלמה הבאה"
        icon="down"
        disabled={nextDisabled}
        onClick={() => actions.reorder(1)}
      />
    </div>
  );
}

function SoundButtons({ view }: { view: CardProps }) {
  const { name, sound, actions } = view;
  const heard = sound === 'on';
  const label = heard ? 'השתק' : 'הפעל שמע';
  return (
    <div className="tile-stack tile-controls" role="group" aria-label="שמע ודיבור">
      <TalkButton
        view={view.talk}
        idle={view.talkOpensCamera ? 'פתח מצלמה לדיבור' : undefined}
        name={name}
        hidden={!view.talkAvailable}
        disabled={view.talkDisabled}
        press={actions.talk}
      />
      <TileButton
        action="sound"
        camera={name}
        label={label}
        title={sound === 'blocked' ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' : label}
        icon={heard ? 'volume' : 'mute'}
        className="action-sound"
        aria-pressed={heard}
        hidden={!sound}
        disabled={view.soundDisabled}
        onClick={actions.sound}
      />
    </div>
  );
}

function PlaybackButtons({ view }: { view: CardProps }) {
  const { name, playing, retry = '', groupEngine, actions } = view;
  return (
    <>
      <TileButton
        action="focus"
        camera={name}
        label="פתח מצלמה עם שליטה"
        icon="focus"
        className="tile-controls open-camera"
        hidden={view.focusHidden}
        disabled={view.catalogPending}
        onClick={actions.focus}
      />
      <div className="playback">
        <TileButton
          action="play"
          camera={name}
          label={playing ? 'השהה' : 'נגן'}
          icon={playing ? 'pause' : 'play'}
          className="play-control"
          disabled={view.playDisabled}
          onClick={event => {
            // The second click of a double click belongs to the picture.
            if (event.detail <= 1) actions.play();
          }}
        />
      </div>
      <div className="tile-recovery">
        <TileButton action="retry" camera={name} label={retry} icon="refresh" hidden={!retry} onClick={actions.retry} />
        <button
          type="button"
          className="button group-engine-action"
          data-action="groupEngine"
          hidden={!groupEngine}
          onClick={actions.switchEngine}
        >
          {groupEngine}
        </button>
      </div>
    </>
  );
}
