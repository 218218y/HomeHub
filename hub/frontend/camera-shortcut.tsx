import { CameraAngles } from '../../apps/camera/web/camera-angles.tsx';
import { LiveQualityControls } from '../../apps/camera/web/live-quality.tsx';
import { MovementPad } from '../../apps/camera/web/movement-pad.tsx';
import { interrupted } from './camera-shortcut-return.ts';
import { fault } from './camera-shortcut-stream.ts';
import { CornerButtons, PlayButton, DeviceButtons, RecordingsButton } from './camera-shortcut-controls.tsx';

import { useCameraTile, type CameraTile } from './camera-shortcut-tile.ts';

/** Two presses on these are their own, and not a request for full screen. */
const ownUse = 'button, input, select, a, summary, dialog, .tile-controls, .playback, .ptz-controls, .tile-quality';

export function CameraShortcutView({
  fallback,
  ...options
}: Parameters<typeof useCameraTile>[0] & { fallback: () => void }) {
  const tile = useCameraTile(options);
  const { viewer, camera, playing, stage, screen, layer, showQuality, resolution, status, explanation } = tile;
  const name = camera?.name ?? 'מצלמה';
  // The recordings add their own classes to the stage and to the screen, so these stay as they are.
  return (
    <section className="camera-shortcut" aria-label={name}>
      <div
        ref={stage}
        className="camera-card camera-shortcut-stage"
        data-state={playing ? 'live' : 'idle'}
        tabIndex={0}
        aria-label="תמונת המצלמה"
        onKeyDown={event => {
          if (event.target !== event.currentTarget || event.key !== 'Enter' || event.repeat) return;
          event.preventDefault();
          void viewer.current?.toggle();
        }}
      >
        <RecordingsButton tile={tile} />
        <div
          ref={screen}
          className="tile-screen"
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
          <div className="tile-quality" data-no-reorder="" hidden={!showQuality && !resolution}>
            <LiveQualityControls
              value={tile.quality}
              choose={value => tile.press({ kind: 'quality', value })}
              quality={{
                dimensions: resolution,
                available: showQuality,
                requested: tile.requestedQuality,
                failed: tile.qualityFailed,
                waiting: tile.qualityWaits,
              }}
            />
          </div>
          <PlayButton tile={tile} />
          <Movement tile={tile} name={name} />
          <DeviceButtons tile={tile} />
          <p className="camera-shortcut-status" role="status">
            {explanation || (!camera?.move ? tile.actionStatus : '')}
          </p>
          {(status === fault || status === interrupted) && (
            <button className="button camera-shortcut-compatibility" type="button" onClick={fallback}>
              תצוגת תאימות
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/** The arrows and the saved angles, while the picture of a motor camera is open. */
function Movement({ tile, name }: { tile: CameraTile; name: string }) {
  const { control, camera, attempt, shownCurrent, playing, busy, angles } = tile;
  if (!control || !camera?.move || attempt?.stream.mode !== 'xiaomi') return null;
  const disabled = !shownCurrent || !playing || busy;
  return (
    <>
      <MovementPad
        disabled={disabled}
        busy={tile.moving}
        status={tile.actionStatus}
        press={tile.move}
        release={tile.releaseMove}
      />
      <CameraAngles view={angles.view} camera={name} disabled={disabled} actions={angles.actions} />
    </>
  );
}
