import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

type PlaybackView = {
  name: string;
  status: string;
  engine: string;
  playing: boolean;
  playDisabled: boolean;
  retry?: string;
  groupEngine?: string;
  sound?: 'on' | 'off' | 'blocked';
  soundDisabled: boolean;
  powerLabel?: string;
  powerBusy: boolean;
  poweredOff: boolean;
};

type PlaybackActions = {
  toggle: () => void;
  retry: () => void;
  switchEngine: () => void;
  toggleSound: () => void;
  togglePower: () => void;
};

const icons = new URL('icons.svg', new URL(/* @vite-ignore */ '.', import.meta.url)).href;

export function mountLivePlayback(card: HTMLElement, actions: PlaybackActions) {
  const playback = card.querySelector('.playback');
  const status = card.querySelector('.tile-screen-status');
  const recovery = card.querySelector('.tile-recovery');
  const sound = card.querySelector('.tile-stack');
  const corners = card.querySelector('.tile-corners');
  if (!playback || !status || !recovery || !sound || !corners) throw new Error('Missing live Camera playback controls');
  const root = createRoot(playback);
  let view: PlaybackView | undefined;
  let disposed = false;
  return {
    update(next: PlaybackView) {
      if (disposed || view && view.name === next.name && view.status === next.status && view.engine === next.engine &&
          view.playing === next.playing && view.playDisabled === next.playDisabled &&
          view.retry === next.retry && view.groupEngine === next.groupEngine &&
          view.sound === next.sound && view.soundDisabled === next.soundDisabled &&
          view.powerLabel === next.powerLabel && view.powerBusy === next.powerBusy && view.poweredOff === next.poweredOff) return;
      const initial = !view;
      view = next;
      const play = next.playing ? 'השהה' : 'נגן';
      const unmuted = next.sound === 'on';
      const soundAction = unmuted ? 'השתק' : 'הפעל שמע';
      const controls = <>
        <button type="button" className="tile-button play-control" data-action="play" title={play}
          aria-label={`${play} – ${next.name}`} disabled={next.playDisabled} onClick={event => {
            if (event.detail <= 1 && view && !view.playDisabled) actions.toggle();
          }}><svg aria-hidden="true"><use href={icons + (next.playing ? '#pause' : '#play')} /></svg></button>
        {createPortal(<>
          <span className="status-text" role="status">{next.status}</span>
          <span className="engine-label" dir="auto">{next.engine}</span>
        </>, status)}
        {createPortal(<>
          <button type="button" className="tile-button" data-action="retry" title={next.retry}
            aria-label={next.retry && `${next.retry} – ${next.name}`} hidden={!next.retry}
            onClick={() => { if (view?.retry) actions.retry(); }}>
            <svg aria-hidden="true"><use href={icons + '#refresh'} /></svg>
          </button>
          <button type="button" className="button group-engine-action" data-action="groupEngine" hidden={!next.groupEngine}
            onClick={() => { if (view?.groupEngine) actions.switchEngine(); }}>{next.groupEngine}</button>
        </>, recovery)}
        {createPortal(<button type="button" className="tile-button action-sound" data-action="sound"
          title={next.sound === 'blocked' ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' : soundAction}
          aria-label={`${soundAction} – ${next.name}`} aria-pressed={unmuted}
          hidden={!next.sound} disabled={next.soundDisabled} onClick={() => {
            if (view?.sound && !view.soundDisabled) actions.toggleSound();
          }}><svg aria-hidden="true"><use href={icons + (unmuted ? '#volume' : '#mute')} /></svg></button>, sound)}
        {createPortal(<button type="button" className="tile-button action-power" data-action="power" title={next.powerLabel}
          aria-label={next.powerLabel && `${next.powerLabel} – ${next.name}`} hidden={!next.powerLabel}
          disabled={next.powerBusy} data-off={next.poweredOff ? '' : undefined}
          onClick={() => { if (view?.powerLabel && !view.powerBusy) actions.togglePower(); }}>
          <svg aria-hidden="true"><use href={icons + '#power'} /></svg></button>, corners)}
      </>;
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
