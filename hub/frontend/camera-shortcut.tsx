import { Icon } from '../../shared/ui/react/Icon.tsx';
import { AppArtwork } from './home-grid.tsx';
import { LiveQualityControls } from '../../apps/camera/web/live-quality.tsx';
import { MovementPad } from '../../apps/camera/web/movement-pad.tsx';
import { CameraShortcutArchive } from './camera-shortcut-archive.tsx';
import { fault } from './camera-shortcut-stream.ts';
import { CornerButtons, PlayButton, DeviceButtons } from './camera-shortcut-controls.tsx';

import { useCameraTile } from './camera-shortcut-tile.ts';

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
    changeQuality,
    requestedQuality,
    qualityFailed,
    control,
    attempt,
    current,
    busy,
    actionStatus,
    send,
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
          if (
            !(event.target instanceof Element) ||
            event.target.closest('button, input, select, a, summary, [data-no-reorder]')
          )
            return;
          void viewer.current?.toggle();
        }}
      >
        <CornerButtons tile={tile} />
        {!playing && !inArchive && <AppArtwork art="camera" />}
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
            close={() => closeArchive(true)}
          />
        )}
        <div className="tile-quality" data-no-reorder="" hidden={inArchive || (!showQuality && !resolution)}>
          <LiveQualityControls
            value={quality}
            choose={changeQuality}
            quality={{
              dimensions: resolution,
              available: showQuality,
              requested: requestedQuality,
              failed: qualityFailed,
            }}
          />
        </div>
        <PlayButton tile={tile} />
        {control && camera?.move && attempt?.stream.mode === 'xiaomi' && !inArchive && (
          <MovementPad
            disabled={!current || !playing || busy}
            busy={busy}
            status={actionStatus}
            icon={name => <Icon name={name} />}
            move={direction => void send({ kind: 'step', direction })}
          />
        )}
        <DeviceButtons tile={tile} />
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
