// Recording what is being watched. The recording ends with the presented source.
import { bindMediaRecording } from './live-recording.js';

const archiveRecordingTab = crypto.randomUUID();

/** @typedef {ReturnType<typeof archiveCapture>} Capture */

/**
 * @param {{
 *   state: import('./recording-state.js').PlayerState, show: import('./recording-parts.js').ShowPlayer,
 *   recordAudio: (() => boolean) | undefined, mount: string, signal: AbortSignal
 * }} options Without `recordAudio`, what is watched here cannot be recorded.
 */
export function archiveCapture({ state, show, recordAudio, mount, signal }) {
  const recording =
    recordAudio &&
    bindMediaRecording(view => show({ recording: view }), archiveRecordingTab, {
      source: () => (state.captureSource?.mediaMs === undefined ? undefined : state.captureSource),
      includeAudio: recordAudio,
      mount,
      unavailable: () => state.captureHint && (state.speed === 1 ? state.captureHint : 'הקלטה זמינה במהירות 1×'),
      label: 'הקלט צפייה מהארכיון',
    });

  function retireCapture() {
    if (!state.captureSource || !recording) return;
    const { generation, camera, view } = state.captureSource;
    // stop() snapshots the last presented frame before the source can change.
    void recording.stop().finally(() =>
      fetch(mount + '/api/live-recordings/' + camera + '/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'live-recording' },
        body: JSON.stringify({ id: generation, generation, view, tab: archiveRecordingTab }),
        keepalive: true,
        signal: AbortSignal.timeout(4500),
      }).catch(() => {}),
    );
    state.captureSource = state.captureEnd = undefined;
    state.captureHint = 'בחרו מחדש את הקטע כדי להקליט ממנו';
    recording.render();
  }
  if (recording) window.addEventListener('pagehide', retireCapture, { signal });

  return {
    available: Boolean(recording),
    tab: archiveRecordingTab,
    retire: retireCapture,
    render: () => recording?.render(),
    suspend: () => recording?.suspend(),
    record: () => void recording?.press(),
    download: () => recording?.download(),
  };
}
