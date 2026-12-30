import { LiveQualityControls } from '../../apps/camera/web/live-quality.tsx';
import { MovementPad } from '../../apps/camera/web/movement-pad.tsx';
import { CameraShortcutArchive } from './camera-shortcut-archive.tsx';
import { fault } from './camera-shortcut-stream.ts';
import { CornerButtons, PlayButton, DeviceButtons, RecordingsButton } from './camera-shortcut-controls.tsx';

import { useCameraTile } from './camera-shortcut-tile.ts';

/** Two presses on these are their own, and not a request for full screen. */
const ownUse =
  'button, input, select, a, summary, dialog, .tile-controls, .playback, .ptz-controls, .tile-quality, .archive-overlay, .recording-controls';

export function CameraShortcutView({
  fallback,
  ...options
}: Parameters<typeof useCameraTile>[0] & { fallback: () => void }) {
  const tile = useCameraTile(options);
  const {
    viewer,
    camera,
    playing,
    inArchive,
    stage,
    layer,
    expanded,
    local,
    mount,
    gateway,
    closeArchive,
    showQuality,
    resolution,
    quality,
    requestedQuality,
    qualityFailed,
    qualityWaits,
    control,
    attempt,
    shownCurrent,
    busy,
    move,
    moving,
    stopMove,
    actionStatus,
    press,
    status,
    explanation,
  } = tile;
  return (
    <section
      className="camera-card camera-shortcut"
      data-state={playing ? 'live' : 'idle'}
      aria-label={camera?.name ?? 'מצלמה'}
    >
      <div
        ref={stage}
        className="tile-screen camera-shortcut-stage"
        data-archive={inArchive}
        tabIndex={0}
        aria-label="תמונת המצלמה"
        onKeyDown={event => {
          if (event.target !== event.currentTarget || event.key !== 'Enter' || event.repeat) return;
          event.preventDefault();
          void viewer.current?.toggle();
        }}
        onDoubleClick={event => {
          if (!(event.target instanceof Element) || event.target.closest(ownUse)) return;
          void viewer.current?.toggle();
        }}
      >
        <CornerButtons tile={tile} />
        {camera && (
          <h3 className="tile-name camera-shortcut-name" dir="auto">
            {camera.name}
          </h3>
        )}
        {playing && (
          <span className="camera-shortcut-live-label" role="status">
            בשידור חי
          </span>
        )}
        <div ref={layer} className="video-layer camera-shortcut-video" aria-label={camera?.name ?? 'וידאו מהמצלמה'} />
        {inArchive && camera && (
          <CameraShortcutArchive
            key={camera.id}
            camera={camera.id}
            direct={camera.direct}
            expanded={expanded}
            local={local}
            mount={mount}
            gateway={gateway}
            close={closeArchive}
          />
        )}
        <div className="tile-quality" data-no-reorder="" hidden={inArchive || (!showQuality && !resolution)}>
          <LiveQualityControls
            value={quality}
            choose={value => press({ kind: 'quality', value })}
            quality={{
              dimensions: resolution,
              available: showQuality,
              requested: requestedQuality,
              failed: qualityFailed,
              waiting: qualityWaits,
            }}
          />
        </div>
        <PlayButton tile={tile} />
        {control && camera?.move && attempt?.stream.mode === 'xiaomi' && !inArchive && (
          <MovementPad
            disabled={!shownCurrent || !playing || busy}
            busy={moving}
            status={actionStatus}
            press={move}
            release={stopMove}
          />
        )}
        <DeviceButtons tile={tile} />
        <RecordingsButton tile={tile} />
        {!inArchive && (
          <p className="camera-shortcut-status" role="status">
            {explanation || (!camera?.move ? actionStatus : '')}
          </p>
        )}
        {status === fault && !inArchive && (
          <button className="button camera-shortcut-compatibility" type="button" onClick={fallback}>
            תצוגת תאימות
          </button>
        )}
      </div>
    </section>
  );
}
