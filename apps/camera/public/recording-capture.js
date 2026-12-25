// Recording what is being watched. The recording ends with the presented source.
import { bindMediaRecording } from './live-recording.js';

const archiveRecordingTab = crypto.randomUUID();

/** @typedef {ReturnType<typeof archiveCapture>} Capture */

/** Shows a recording on the controls of the player. @param {HTMLButtonElement} button @param {HTMLElement} panel */
function painter(button, panel) {
  const status = /** @type {HTMLElement} */ (panel.querySelector('.live-recording-status'));
  const clock = /** @type {HTMLOutputElement} */ (panel.querySelector('.live-recording-time'));
  const file = /** @type {HTMLButtonElement} */ (panel.querySelector('button'));
  /** @param {import('./live-recording.js').RecordingView} view */
  return view => {
    const { label, description } = view;
    button.hidden = view.hidden;
    button.disabled = view.disabled;
    button.title = description ? `${label} · ${description}` : label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', String(view.active));
    button.setAttribute('aria-disabled', String(view.disabled || view.unavailable));
    if (description) button.setAttribute('aria-description', description);
    else button.removeAttribute('aria-description');
    panel.hidden = !view.open;
    if (status.textContent !== view.message) status.textContent = view.message;
    clock.hidden = !view.time;
    clock.value = view.time;
    file.hidden = !view.file;
    file.disabled = view.downloading;
  };
}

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
    bindMediaRecording(painter(captureButton, capturePanel), archiveRecordingTab, {
      source: () => (state.captureSource?.mediaMs === undefined ? undefined : state.captureSource),
      includeAudio: () =>
        /** @type {HTMLInputElement | null} */ (document.getElementById('record-source-audio'))?.checked ?? true,
      unavailable: () =>
        state.captureHint && (Number(speed.value) === 1 ? state.captureHint : 'הקלטה זמינה במהירות 1×'),
      label: 'הקלט צפייה מהארכיון',
    });
  if (recording) {
    captureButton.addEventListener('click', recording.press, { signal });
    capturePanel.querySelector('button')?.addEventListener('click', recording.download, { signal });
  }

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
