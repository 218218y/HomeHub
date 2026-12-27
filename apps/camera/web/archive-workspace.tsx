// Where recordings are watched: the picture, the ruler of the day, and what can be done with them. The same workspace
// stands in the window of the recordings, in every tile of the recordings page, and over the live picture of a card.
import { createRef, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { WorkspaceView } from '../public/archive-view.js';
import type { DockActions, DockView } from '../public/camera-card-review.js';
import { CardDock } from './archive-dock.tsx';
import { EventPanel } from './archive-events.tsx';
import { ClipStrip } from './archive-export.tsx';
import { LocalRecordingNote, Notice, TimePreview } from './archive-messages.tsx';
import { NativePlayer } from './archive-native.tsx';
import { mountArchiveTimeline, Rail, TimelineDates } from './archive-timeline-view.tsx';
import { mountView } from './mounted-view.tsx';
import { RecordButton, RecordingStatus } from './recording-controls.tsx';
import { PlayButton, PlayerMessage, SoundButton, SpeedMenu, VolumeSlider } from './recording-transport.tsx';

/** What a workspace hands to the modules that play in it. They send changes, and the page shows them at once. */
export type ArchiveWorkspace = {
  /** Its classes follow the presentation: full screen, an open timeline, and controls that were just used. */
  host: HTMLElement;
  mountTimeline: typeof mountArchiveTimeline;
  screen: HTMLElement;
  overlay: HTMLElement;
  /** Opens the timeline over a picture that has no room beside it. */
  trigger: HTMLElement;
  /** Only where the workspace itself opens in full screen. */
  fullscreen: HTMLButtonElement | null;
  /** The place in the clip that can be saved, where clips are saved. */
  clipRange: HTMLInputElement | null;
  update(patch: Partial<WorkspaceView>): void;
  updatePart<Key extends 'player' | 'events' | 'clip' | 'native'>(key: Key, patch: Partial<WorkspaceView[Key]>): void;
  dispose(): void;
};

function workspace(
  host: HTMLElement,
  { update, updatePart, dispose }: Pick<ArchiveWorkspace, 'update' | 'updatePart' | 'dispose'>,
  iconAsset?: string,
): ArchiveWorkspace {
  const part = (selector: string) => {
    const found = host.querySelector<HTMLElement>(selector);
    if (!found) throw new Error('The workspace of the recordings has no ' + selector);
    return found;
  };
  return {
    host,
    mountTimeline: (overlay, actions) => mountArchiveTimeline(overlay, actions, iconAsset),
    screen: part('.archive-screen'),
    overlay: part('.archive-overlay'),
    trigger: part('.archive-timeline-trigger'),
    fullscreen: host.querySelector('.archive-fullscreen'),
    clipRange: host.querySelector('.recording-progress input'),
    update,
    updatePart,
    dispose,
  };
}

/** In the window of the recordings, which keeps this place for it. */
export function mountArchivePlayer(host: HTMLElement, initial: WorkspaceView) {
  return workspace(host, mountView(host, WindowWorkspace, initial));
}

/** A moment as a clock shows it. */
export type Moment = { iso: string; text: string };
type Tile = {
  id: string;
  name: string;
  /** The time in the picture. */
  clock: Moment | undefined;
};
type TileProps = WorkspaceView & Tile & { grid: Element; host: RefObject<HTMLElement | null> };

/** In a tile of its own on the recordings page. */
export function mountReviewTile(grid: Element, camera: Pick<Tile, 'id' | 'name'>, initial: WorkspaceView) {
  const host = createRef<HTMLElement>();
  const view = mountView<TileProps>(document.createElement('div'), ReviewTile, {
    ...initial,
    ...camera,
    clock: undefined,
    grid,
    host,
  });
  if (!host.current) throw new Error('The recordings page has no tile for ' + camera.id);
  return { ...workspace(host.current, view), showClock: (clock: Moment | undefined) => view.update({ clock }) };
}

type Card = { id: string; card: HTMLElement; screen: HTMLElement };
type CardProps = WorkspaceView & Card & { dock: DockView; dockActions: DockActions };

/** On the card of a camera, over its live picture. The card itself has the button that opens the timeline. */
export function mountCardWorkspace(
  { id, card, screen }: Card,
  dock: DockView,
  dockActions: DockActions,
  initial: WorkspaceView,
  iconAsset?: string,
) {
  const place = { id, card, screen, dock, dockActions };
  const view = mountView<CardProps>(document.createElement('div'), CardWorkspace, { ...initial, ...place }, iconAsset);
  return {
    ...workspace(card, view, iconAsset),
    showDock: (patch: Partial<DockView>) => view.updatePart('dock', patch),
  };
}

/** The name of the timeline on a card, for the button that opens it. */
export const cardTimeline = (camera: string) => 'camera-timeline-' + camera;

function WindowWorkspace(view: WorkspaceView) {
  const id = useId();
  const focus = useRef(-1);
  return (
    <>
      <Surface view={view} icon="play" prompt="בחרו הקלטה כדי לצפות בה">
        <TimePreview preview={view.preview} />
        <FullscreenButton view={view} />
      </Surface>
      <Overlay
        id={id}
        view={view}
        className="archive-overlay"
        header={
          <>
            <TimelineDates compact={false} />
            {!view.floating && <Transport view={view} focus={focus} />}
          </>
        }
      >
        <EventPanel events={view.events} menu={view.menu} open={view.actions?.menu} choose={view.actions?.event} />
      </Overlay>
      <TimelineTrigger timeline={id} view={view} />
      {view.floating && <Transport view={view} focus={focus} />}
    </>
  );
}

function ReviewTile(view: TileProps) {
  const id = useId();
  const focus = useRef(-1);
  const heading = 'review-' + view.id;
  return createPortal(
    <section ref={view.host} className="review-video" aria-labelledby={heading}>
      <div className="review-tile-heading">
        <h2 id={heading} dir="auto">
          {view.name}
        </h2>
        <time className="review-tile-time" dir="ltr" dateTime={view.clock?.iso} hidden={!view.clock}>
          {view.clock?.text}
        </time>
      </div>
      <Surface view={view} icon="sd-card" prompt="בחרו תאריך ושעה לצפייה">
        {view.player.controls && !view.floating && view.player.grouped && (
          <PlayButton
            view={view.player}
            className="tile-button recording-play review-picture-play"
            press={() => view.actions?.player.togglePlayback()}
          />
        )}
        {view.player.controls && !view.floating && view.player.grouped && (
          <RecordButton view={view.player.recording} press={() => view.actions?.player.record()} archive />
        )}
        <TimePreview preview={view.preview} />
        <FullscreenButton view={view} />
      </Surface>
      <Overlay
        id={id}
        view={view}
        className="archive-overlay review-archive-dock"
        header={
          <>
            <TimelineDates compact />
            {!view.floating && <Transport view={view} focus={focus} pictureControls={view.player.grouped} />}
            <EventPanel
              events={view.events}
              menu={view.menu}
              open={view.actions?.menu}
              choose={view.actions?.event}
              compact
            />
          </>
        }
      />
      <TimelineTrigger timeline={id} view={view} />
      {view.floating && <Transport view={view} focus={focus} />}
    </section>,
    view.grid,
  );
}

function CardWorkspace(view: CardProps) {
  const focus = useRef(-1);
  return (
    <>
      {createPortal(
        <>
          <Surface
            view={view}
            icon="play"
            prompt={view.dock.working && !view.dock.ready ? 'טוען את רשימת ההקלטות…' : 'בחרו הקלטה כדי לצפות בה'}
            hidden={!view.dock.picture}
          />
          <TimePreview preview={view.preview} />
        </>,
        view.screen,
      )}
      {createPortal(
        <>
          <CardDock id={cardTimeline(view.id)} view={view} dock={view.dock} dockActions={view.dockActions} />
          {view.floating && <Transport view={view} focus={focus} />}
        </>,
        view.card,
      )}
    </>
  );
}

/** The picture. The video belongs to the player, which also keeps its last frame here while another one opens. */
function Surface({
  view: { player, actions },
  icon,
  prompt,
  hidden = false,
  children,
}: {
  view: WorkspaceView;
  icon: string;
  prompt: string;
  hidden?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="archive-screen" data-no-reorder="" hidden={hidden}>
      <div className="archive-placeholder" hidden={!player.placeholder}>
        <Icon name={icon} />
        <p>{player.prompt ?? prompt}</p>
      </div>
      <video playsInline muted preload="none" hidden />
      <RecordingStatus view={player.recording} download={() => actions?.player.download()} />
      {children}
    </div>
  );
}

function FullscreenButton({ view: { full, actions } }: { view: WorkspaceView }) {
  const label = full ? 'צא ממסך מלא' : 'מסך מלא';
  return (
    <button
      type="button"
      className="tile-button archive-fullscreen"
      aria-label={label}
      title={label}
      onClick={actions?.fullscreen}
    >
      <Icon name={full ? 'contract-diagonal' : 'expand-diagonal'} />
    </button>
  );
}

function TimelineTrigger({
  timeline,
  view: { full, timelineOpen, actions },
}: {
  timeline: string;
  view: WorkspaceView;
}) {
  return (
    <button
      type="button"
      className="archive-timeline-trigger"
      aria-label="ציר הקלטות"
      aria-controls={timeline}
      aria-expanded={timelineOpen}
      hidden={!full}
      onClick={actions?.timeline}
    />
  );
}

/** The ruler and everything below the picture. In full screen it lies over the picture, folded until it is wanted. */
function Overlay({
  id,
  view,
  className,
  header,
  children,
}: {
  id: string;
  view: WorkspaceView;
  className: string;
  header: ReactNode;
  children?: ReactNode;
}) {
  const { player, clip, actions } = view;
  return (
    <div id={id} className={className} inert={view.folded}>
      <Rail shown={view.rail} header={header}>
        {children}
      </Rail>
      <ClipStrip view={clip} actions={actions?.clip} />
      <div className="archive-media-bar">
        <LocalRecordingNote remote={view.remote} />
        <PlayerMessage view={player} className="archive-player-status" recover={() => actions?.player.recover()} />
        <p className="archive-download-status" role="status">
          {clip.message}
        </p>
      </div>
      <NativePlayer view={view.native} actions={view.nativeActions} />
      <Notice notice={view.notice} />
      <button type="button" className="button archive-gap-next" hidden={!view.later} onClick={actions?.later}>
        המשך להקלטה הבאה
      </button>
    </div>
  );
}

/**
 * The buttons of the player. They stand beside the days, and on the picture when the timeline lies over it. A button
 * that has the focus keeps it when they move.
 */
function Transport({
  view: { player, actions },
  focus,
  pictureControls = false,
}: {
  pictureControls?: boolean;
  view: WorkspaceView;
  /** Which of the buttons had the focus when they moved. */
  focus: RefObject<number>;
}) {
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const buttons = [...(group.current?.querySelectorAll<HTMLElement>('button, input') ?? [])];
    buttons[focus.current]?.focus({ preventScroll: true });
    return () => {
      focus.current = buttons.findIndex(button => button === document.activeElement);
    };
  }, [focus]);
  return (
    <div ref={group} className="recording-controls" role="group" aria-label="פקדי ניגון" hidden={!player.controls}>
      {!pictureControls && (
        <PlayButton
          view={player}
          className="icon-button recording-play"
          press={() => actions?.player.togglePlayback()}
        />
      )}
      <div className="recording-side-controls">
        {!pictureControls && <RecordButton view={player.recording} press={() => actions?.player.record()} archive />}
        <SpeedMenu
          view={player}
          className="icon-button recording-speed"
          speeds={[0.5, 1, 4, 16]}
          choose={rate => actions?.player.chooseSpeed(rate)}
        />
        <SoundButton
          view={player}
          className="icon-button recording-audio"
          press={() => actions?.player.toggleSound()}
        />
      </div>
      <VolumeSlider view={player} className="recording-volume" change={level => actions?.player.setVolume(level)} />
    </div>
  );
}
