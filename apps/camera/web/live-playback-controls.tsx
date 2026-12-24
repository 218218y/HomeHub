import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

const directions = [
  ['up', 'up', 'הזזה למעלה', 'ArrowUp'],
  ['left', 'arrow', 'הזזה שמאלה', 'ArrowLeft'],
  ['right', 'right', 'הזזה ימינה', 'ArrowRight'],
  ['down', 'down', 'הזזה למטה', 'ArrowDown'],
] as const;
type Direction = (typeof directions)[number][0];
type Movement = { disabled: boolean; busy: boolean; status: string };

type PlaybackView = {
  name: string;
  status: string;
  engine: string;
  playing: boolean;
  playDisabled: boolean;
  retry?: string | undefined;
  groupEngine?: string | undefined;
  sound?: 'on' | 'off' | 'blocked' | undefined;
  soundDisabled: boolean;
  movement?: Movement | undefined;
};

type PlaybackActions = {
  toggle: () => void;
  retry: () => void;
  switchEngine: () => void;
  toggleSound: () => void;
  move: (direction: Direction) => void;
};

const icons = new URL('icons.svg', new URL(/* @vite-ignore */ '.', import.meta.url)).href;

export function mountLivePlayback(card: HTMLElement, actions: PlaybackActions) {
  const playback = card.querySelector('.playback');
  const status = card.querySelector('.tile-screen-status');
  const recovery = card.querySelector('.tile-recovery');
  const sound = card.querySelector('.tile-stack');
  const screen = card.querySelector('.tile-screen');
  if (!playback || !status || !recovery || !sound || !screen) throw new Error('Missing live Camera playback controls');
  const root = createRoot(playback);
  let view: PlaybackView | undefined;
  let disposed = false;
  function move(direction: Direction) {
    if (view?.movement && !view.movement.disabled && !view.movement.busy) actions.move(direction);
  }
  return {
    update(next: PlaybackView) {
      if (
        disposed ||
        (view &&
          view.name === next.name &&
          view.status === next.status &&
          view.engine === next.engine &&
          view.playing === next.playing &&
          view.playDisabled === next.playDisabled &&
          view.retry === next.retry &&
          view.groupEngine === next.groupEngine &&
          view.sound === next.sound &&
          view.soundDisabled === next.soundDisabled &&
          view.movement?.disabled === next.movement?.disabled &&
          view.movement?.busy === next.movement?.busy &&
          view.movement?.status === next.movement?.status)
      )
        return;
      const initial = !view;
      view = next;
      const play = next.playing ? 'השהה' : 'נגן';
      const unmuted = next.sound === 'on';
      const soundAction = unmuted ? 'השתק' : 'הפעל שמע';
      const controls = (
        <>
          <button
            type="button"
            className="tile-button play-control"
            data-action="play"
            title={play}
            aria-label={`${play} – ${next.name}`}
            disabled={next.playDisabled}
            onClick={event => {
              if (event.detail <= 1 && view && !view.playDisabled) actions.toggle();
            }}
          >
            <svg aria-hidden="true">
              <use href={icons + (next.playing ? '#pause' : '#play')} />
            </svg>
          </button>
          {createPortal(
            <>
              <span className="status-text" role="status">
                {next.status}
              </span>
              <span className="engine-label" dir="auto">
                {next.engine}
              </span>
            </>,
            status,
          )}
          {createPortal(
            <>
              <button
                type="button"
                className="tile-button"
                data-action="retry"
                title={next.retry}
                aria-label={next.retry && `${next.retry} – ${next.name}`}
                hidden={!next.retry}
                onClick={() => {
                  if (view?.retry) actions.retry();
                }}
              >
                <svg aria-hidden="true">
                  <use href={icons + '#refresh'} />
                </svg>
              </button>
              <button
                type="button"
                className="button group-engine-action"
                data-action="groupEngine"
                hidden={!next.groupEngine}
                onClick={() => {
                  if (view?.groupEngine) actions.switchEngine();
                }}
              >
                {next.groupEngine}
              </button>
            </>,
            recovery,
          )}
          {createPortal(
            <button
              type="button"
              className="tile-button action-sound"
              data-action="sound"
              title={next.sound === 'blocked' ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' : soundAction}
              aria-label={`${soundAction} – ${next.name}`}
              aria-pressed={unmuted}
              hidden={!next.sound}
              disabled={next.soundDisabled}
              onClick={() => {
                if (view?.sound && !view.soundDisabled) actions.toggleSound();
              }}
            >
              <svg aria-hidden="true">
                <use href={icons + (unmuted ? '#volume' : '#mute')} />
              </svg>
            </button>,
            sound,
          )}
          {next.movement &&
            createPortal(
              <div
                role="group"
                aria-label="כיוון המצלמה"
                className="ptz-controls tile-controls"
                data-no-reorder=""
                aria-busy={next.movement.busy || undefined}
                onKeyDown={event => {
                  const direction = directions.find(([, , , key]) => key === event.key)?.[0];
                  if (!direction) return;
                  event.preventDefault();
                  if (!event.repeat) move(direction);
                }}
              >
                <div className="ptz-arrows" dir="ltr">
                  {directions.map(([direction, glyph, label]) => (
                    <button
                      key={direction}
                      type="button"
                      data-direction={direction}
                      aria-label={label}
                      title={label}
                      disabled={next.movement?.disabled}
                      onClick={event => {
                        if (event.detail <= 1) move(direction);
                      }}
                    >
                      <svg aria-hidden="true">
                        <use href={icons + '#' + glyph} />
                      </svg>
                    </button>
                  ))}
                </div>
                <span className="ptz-status" role="status">
                  {next.movement.status}
                </span>
              </div>,
              screen,
            )}
        </>
      );
      // The catalog inserts a complete card. Later observations can batch.
      if (initial) flushSync(() => root.render(controls));
      else root.render(controls);
    },
    dispose() {
      disposed = true;
      view = undefined;
      root.unmount();
    },
  };
}
