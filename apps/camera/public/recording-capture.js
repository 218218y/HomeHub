// Recording what is being watched. The recording ends with the presented source.
import { bindMediaRecording } from './live-recording.js';

const archiveRecordingTab = crypto.randomUUID();

/** @typedef {ReturnType<typeof archiveCapture>} Capture */

/**
 * @param {{
 *   state: import('./recording-state.js').PlayerState, screen: HTMLElement, controls: HTMLElement,
 *   speed: {value: number}, signal: AbortSignal
 * }} options
 */
export function archiveCapture({ state, screen, controls, speed, signal }) {
  /** @type {HTMLButtonElement | null} */
  const captureButton = controls.querySelector('.recording-capture');
  /** @type {HTMLElement | null} */
  const capturePanel = screen.querySelector('.archive-capture-status');
  const recording =
    captureButton &&
    capturePanel &&
    bindMediaRecording(captureButton, capturePanel, archiveRecordingTab, {
      source: () => (state.captureSource?.mediaMs === undefined ? undefined : state.captureSource),
      includeAudio: () =>
        /** @type {HTMLInputElement | null} */ (document.getElementById('record-source-audio'))?.checked ?? true,
      unavailable: () =>
        state.captureHint && (Number(speed.value) === 1 ? state.captureHint : 'הקלטה זמינה במהירות 1×'),
      label: 'הקלט צפייה מהארכיון',
      signal,
    });

  function retireCapture() {
    if (!state.captureSource || !recording) return;
    const { generation, camera, view } = state.captureSource;
    // stop() snapshots the last presented frame before the source can change.
    void recording.stop().finally(() =>
      fetch('/api/live-recordings/' + camera + '/release', {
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
  };
}
