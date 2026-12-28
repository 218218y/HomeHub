// Recording what is being watched. The camera is read in windows of up to five minutes. A recording goes on from one
// window to the next, and ends when the viewer moves to another time.
import { bindMediaRecording } from './live-recording.js';

const archiveRecordingTab = crypto.randomUUID();
/** The next window opens within this time, or the recording ends. The service gives up after twelve seconds. */
const nextWindowMs = 10000;
/** How far the next window may begin from the end of the last one, in seconds. */
const joinTolerance = 1.5;

/** @typedef {ReturnType<typeof archiveCapture>} Capture */

/**
 * @param {{
 *   state: import('./recording-state.js').PlayerState, show: import('./recording-parts.js').ShowPlayer,
 *   recordAudio: (() => boolean) | undefined, mount: string, signal: AbortSignal
 * }} options Without `recordAudio`, what is watched here cannot be recorded.
 */
export function archiveCapture({ state, show, recordAudio, mount, signal }) {
  /** A recording that waits for the next window. @type {{at: number, source: Source, timer: ReturnType<typeof setTimeout>} | undefined} */
  let carried;
  const recording =
    recordAudio &&
    bindMediaRecording(view => show({ recording: view }), archiveRecordingTab, {
      source: () => (state.speed === 1 && state.captureSource?.mediaMs !== undefined ? state.captureSource : undefined),
      includeAudio: recordAudio,
      mount,
      unavailable: () => state.captureHint && (state.speed === 1 ? state.captureHint : 'הקלטה זמינה במהירות 1×'),
      label: 'הקלט צפייה מהארכיון',
    });

  /** @typedef {import('./live-recording.js').Source} Source */

  /** The service may forget this source. @param {Source} source */
  function release({ generation, camera, view }) {
    void fetch(mount + '/api/live-recordings/' + camera + '/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'live-recording' },
      body: JSON.stringify({ id: generation, generation, view, tab: archiveRecordingTab }),
      keepalive: true,
      signal: AbortSignal.timeout(4500),
    }).catch(() => {});
  }

  /** The recording that waited has nothing to continue with. */
  function drop() {
    if (!carried || !recording) return;
    clearTimeout(carried.timer);
    const { source } = carried;
    carried = undefined;
    void recording.stop().finally(() => release(source));
  }

  function forget() {
    state.captureSource = state.captureEnd = undefined;
    state.captureHint = 'בחרו מחדש את הקטע כדי להקליט ממנו';
    recording?.render();
  }

  function retire() {
    const source = state.captureSource;
    if (!source || !recording) return;
    // stop() snapshots the last presented frame before the source can change.
    void recording.stop().finally(() => release(source));
    forget();
  }
  if (recording)
    window.addEventListener(
      'pagehide',
      () => {
        drop();
        retire();
      },
      { signal },
    );

  return {
    available: Boolean(recording),
    tab: archiveRecordingTab,
    retire,
    drop,
    /** The window was shown to its end. @param {number | undefined} at */
    carry(at) {
      const source = state.captureSource;
      if (!source || !recording?.active || at === undefined) return retire();
      drop();
      carried = { at, source, timer: setTimeout(drop, nextWindowMs) };
      forget();
    },
    /** The picture jumps within its window. A recording ends there, and a new one can begin right after. */
    interrupt() {
      if (!state.captureSource || !recording) return;
      if (recording.active) void recording.stop();
      state.captureSource.mediaMs = undefined;
      recording.render();
    },
    /** The first picture of a window is on the screen. */
    presented() {
      const { at } = carried ?? {};
      if (at === undefined || state.lastPresented === undefined) return recording?.render();
      if (Math.abs(state.lastPresented - at) > joinTolerance) return drop();
      clearTimeout(carried?.timer);
      carried = undefined;
      recording?.follow();
    },
    get recording() {
      return recording?.active === true;
    },
    render: () => recording?.render(),
    suspend: () => recording?.suspend(),
    record: () => void recording?.press(),
    download: () => recording?.download(),
  };
}
