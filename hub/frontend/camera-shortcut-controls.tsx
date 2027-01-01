// The buttons over the picture of a camera tile.
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { cardTimeline } from '../../apps/camera/web/archive-workspace.tsx';
import { CameraShortcutPower } from './camera-shortcut-power.tsx';
import { CameraShortcutMedia } from './camera-shortcut-media.tsx';
import { fault } from './camera-shortcut-stream.ts';
import type { CameraTile } from './camera-shortcut-tile.ts';

export function CornerButtons({ tile }: { tile: CameraTile }) {
  const { fullscreen, viewer, expanded } = tile;
  return (
    <div className="tile-corners tile-controls" data-no-reorder="">
      <button
        ref={fullscreen}
        className="tile-button action-fullscreen"
        type="button"
        onClick={event => {
          if (event.detail <= 1) void viewer.current?.toggle();
        }}
        aria-label={expanded ? 'יציאה ממסך מלא' : 'מסך מלא'}
        title={expanded ? 'יציאה ממסך מלא' : 'מסך מלא'}
        aria-pressed={expanded}
      >
        <Icon name={expanded ? 'focus' : 'expand-diagonal'} />
      </button>
    </div>
  );
}

/** Opens the recordings, from the same place and in the same way as on the camera page. */
export function RecordingsButton({ tile }: { tile: CameraTile }) {
  const { camera, group, shownCurrent, press } = tile;
  const { engaged, timelineOpen, approachTimeline } = tile.review;
  return (
    <button
      type="button"
      className="archive-timeline-trigger"
      aria-label="ציר הקלטות"
      aria-expanded={timelineOpen}
      aria-controls={timelineOpen && camera ? cardTimeline(camera.id) : undefined}
      data-no-reorder=""
      hidden={!camera?.recordings || !group}
      disabled={!engaged && !timelineOpen && (camera?.power !== 'allowed' || !shownCurrent)}
      onPointerEnter={event => {
        if (event.pointerType === 'mouse') approachTimeline();
      }}
      onClick={() => press({ kind: 'archive' })}
    />
  );
}

export function PlayButton({ tile }: { tile: CameraTile }) {
  const { pause, attempt, ready, shownCurrent, visible, powerBlocked, press } = tile;
  return (
    <div className="playback" data-no-reorder="">
      <button
        className="tile-button play-control camera-shortcut-play"
        type="button"
        aria-label={pause ? 'השהה' : 'נגן'}
        title={pause ? 'השהה' : 'נגן'}
        disabled={!attempt && (!ready || !shownCurrent || !visible || powerBlocked)}
        onClick={event => {
          if (event.detail <= 1) press({ kind: 'play' });
        }}
      >
        <Icon name={pause ? 'pause' : 'play'} />
      </button>
    </div>
  );
}

export function DeviceButtons({ tile }: { tile: CameraTile }) {
  const {
    playing,
    sound,
    toggleSound,
    control,
    camera,
    group,
    gateway,
    local,
    groups,
    visible,
    current,
    kept,
    press,
    powerBlocked,
    mount,
    tab,
    media,
    source,
    selected,
    setSound,
    session,
    setAttempt,
    setStatus,
  } = tile;
  return (
    <div className="tile-stack tile-controls" data-no-reorder="">
      {playing && (
        <button
          className="tile-button"
          type="button"
          aria-pressed={sound}
          aria-label={sound ? 'השתק' : 'הפעל שמע'}
          title={sound ? 'השתק' : 'הפעל שמע'}
          onClick={event => {
            if (event.detail <= 1) toggleSound();
          }}
        >
          <Icon name={sound ? 'volume' : 'mute'} />
        </button>
      )}
      {control && camera?.powerControl && group && (
        <CameraShortcutPower
          key={camera.id + '/' + group}
          camera={{ id: camera.id, group, name: camera.name, off: camera.power === 'off' }}
          gateway={gateway}
          local={local}
          groups={groups}
          allowed={visible && current}
          kept={kept}
          blocked={powerBlocked}
        />
      )}
      {control && camera && (
        <CameraShortcutMedia
          key={camera.id}
          camera={camera.id}
          local={local}
          mount={mount}
          gateway={gateway}
          tab={tab}
          controls={media}
          allowed={current && visible}
          kept={kept}
          press={kind => press({ kind })}
          blocked={powerBlocked}
          source={source}
          talk={camera.talk && selected === 'xiaomi'}
          talkPCMA={camera.talkPCMA}
          recording={selected === 'xiaomi' ? camera.liveRecording : camera.go2rtcRecording}
          setSound={setSound}
          reconnect={() => {
            session.current?.dispose();
            setAttempt(undefined);
            setStatus(fault);
          }}
        />
      )}
    </div>
  );
}
