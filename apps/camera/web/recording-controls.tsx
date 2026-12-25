// Recording what a camera shows: the button and the message with the file, on the camera page and on the home page.
import type { RecordingView } from '../public/live-recording.js';

export function RecordButton({ view, press }: { view: RecordingView; press: () => void }) {
  const { label, description } = view;
  return (
    <button
      type="button"
      className="tile-button action-record"
      data-action="record"
      title={description ? `${label} · ${description}` : label}
      aria-label={label}
      aria-description={description}
      aria-pressed={view.active}
      aria-disabled={view.disabled || view.unavailable}
      hidden={view.hidden}
      disabled={view.disabled}
      onClick={press}
    >
      <span className="record-glyph" aria-hidden="true" />
    </button>
  );
}

export function RecordingStatus({ view, download }: { view: RecordingView; download: () => void }) {
  return (
    <div className="live-recording" hidden={!view.open}>
      <span className="live-recording-status" role="status">
        {view.message}
      </span>
      <output className="live-recording-time" aria-live="off" dir="ltr" hidden={!view.time}>
        {view.time}
      </output>
      <button className="button" type="button" hidden={!view.file} disabled={view.downloading} onClick={download}>
        הורד קובץ
      </button>
    </div>
  );
}
