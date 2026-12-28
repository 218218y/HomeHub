import { readJson } from './bounded-json.js';

/**
 * The picture that can be recorded now. `mediaMs` is the presented time, where the source has one.
 * @typedef {{generation: string, audio: boolean, mediaMs?: number | undefined}} Live
 * @typedef {Live & {camera: string, view: string | undefined}} Source
 * @typedef {{
 *   id: string, tab: string, camera: string, view: string | undefined, generation: string, audio: boolean,
 *   mediaMs: number | undefined
 * }} Operation
 * @typedef {{
 *   id: string, state: string, filename?: string, durationMs?: number, audio?: boolean, reason?: string,
 *   error?: string, ticket?: unknown
 * }} Receipt
 */

/**
 * What the recording button and its message show.
 * @typedef {{
 *   hidden: boolean, disabled: boolean, unavailable: boolean, active: boolean, label: string,
 *   description: string | undefined, open: boolean, message: string, time: string, file: boolean, downloading: boolean
 * }} RecordingView
 */
/** Before there is anything to record. @type {RecordingView} */
export const noRecording = {
  hidden: true,
  disabled: false,
  unavailable: false,
  active: false,
  label: 'הקלט שידור חי',
  description: undefined,
  open: false,
  message: '',
  time: '',
  file: false,
  downloading: false,
};

/** @type {Set<string | undefined>} */
const working = new Set(['arming', 'recording', 'finalizing']);
/** @type {Partial<Record<string, string>>} */
const warnings = {
  recordingBusy: 'כבר פועלת הקלטה או שמספר ההקלטות המרבי הגיע.',
  recordingSourceBusy: 'המצלמה קוראת כרגע את רשימת ההקלטות. אפשר להתחיל להקליט כשהקריאה תסתיים.',
  recordingSourceChanged: 'השידור השתנה לפני תחילת ההקלטה.',
  noKeyframe: 'ההקלטה הסתיימה לפני שהתקבל פריים מפתח.',
  recordingDiskFull: 'אין די מקום פנוי לשמירת ההקלטה.',
  recordingSizeLimit: 'ההקלטה הגיעה למגבלת גודל הקובץ.',
  recordingWriteFailed: 'כתיבת ההקלטה לדיסק נכשלה.',
  recordingPublishFailed: 'ההקלטה נשמרה בשם קובץ חלקי.',
  recordingAudioMissing: 'לא התקבל שמע בטווח שהוקלט.',
  recordingAudioClock: 'רציפות השמע במקור נפגעה.',
  recordingClockChanged: 'רציפות זמני המדיה במקור נפגעה.',
  recordingArchiveBuffer: 'הטווח המוצג אינו זמין במאגר ההקלטה.',
  recordingPresentationChanged: 'מיקום הצפייה השתנה במהלך ההקלטה.',
  recordingArchiveInterrupted: 'חלון הצפייה בהקלטה נסגר.',
  sourceClosed: 'חיבור המצלמה נסגר במהלך ההקלטה.',
};

/** @param {number} milliseconds */
function elapsed(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0'))
    .join(':');
}

/**
 * @param {{id: string, owner: string}} camera
 * @param {(view: RecordingView) => void} show
 * @param {string} tab
 * @param {{
 *   source: () => Live | undefined, includeAudio: () => boolean,
 *   unavailable: () => string | undefined, mount?: string
 * }} options
 */
export function bindLiveRecording(camera, show, tab, { source, includeAudio, unavailable, mount = '' }) {
  return bindMediaRecording(show, tab, {
    source() {
      const live = source();
      return live && { ...live, camera: camera.id, view: camera.owner };
    },
    includeAudio,
    unavailable,
    mount,
  });
}

/**
 * @param {(view: RecordingView) => void} show
 * @param {string} tab
 * @param {{
 *   source: () => Source | undefined, unavailable: () => string | undefined, label?: string,
 *   includeAudio?: () => boolean, mount?: string, request?: typeof fetch,
 *   downloadPath?: (ticket: string) => string, retryStart?: boolean
 * }} options
 */
export function bindMediaRecording(
  show,
  tab,
  {
    source,
    includeAudio = () => true,
    unavailable,
    label = noRecording.label,
    mount = '',
    request: fetcher = fetch,
    downloadPath = ticket => mount + '/api/live-recordings/download/' + ticket,
    retryStart = true,
  },
) {
  /** @type {Operation | undefined} */
  let operation;
  /** @type {Receipt | undefined} */
  let snapshot;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let pending = false;
  /** @type {string | undefined} */
  let error;
  let closed = false;
  /** @type {Operation | undefined} */
  let automaticDownload;
  /** @type {Operation | undefined} */
  let downloadRequest;
  /** @type {{request: Operation, result: Promise<void>} | undefined} */
  let stopping;
  /** The recording moves to another source. @type {Promise<void> | undefined} */
  let moving;

  /**
   * @param {'start' | 'follow' | 'status' | 'stop' | 'ticket'} action
   * @param {Operation & {previous?: string}} request
   */
  async function call(action, request, keepalive = false) {
    const { camera, ...body } = request;
    const signal = AbortSignal.timeout(4500);
    const response = await fetcher(mount + '/api/live-recordings/' + camera + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'live-recording' },
      body: JSON.stringify(body),
      keepalive,
      signal,
    });
    const data = /** @type {Receipt | undefined} */ (await readJson(response, signal, 64 * 1024));
    if (!response.ok) throw new Error(data?.error);
    if (
      !data ||
      (action !== 'ticket' &&
        (data.id !== request.id ||
          (!working.has(data.state) && !['ready', 'partial', 'failed'].includes(data.state)) ||
          (data.filename !== undefined &&
            (!['ready', 'partial'].includes(data.state) ||
              typeof data.filename !== 'string' ||
              !/^[A-Za-z0-9_.-]{1,120}\.mp4$/.test(data.filename)))))
    ) {
      throw new Error('invalidRecordingReceipt');
    }
    return data;
  }

  /** @param {Operation} request */
  function presented(request) {
    const available = source();
    if (available?.generation === request.generation && available.mediaMs !== undefined)
      request.mediaMs = available.mediaMs;
    return request;
  }

  /** @param {Operation} request @param {string} filename */
  async function downloadFile(request, filename) {
    downloadRequest = request;
    render();
    try {
      const { ticket } = await call('ticket', request);
      if (closed) return;
      const link = document.createElement('a');
      if (typeof ticket !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ticket))
        throw new Error('invalidRecordingTicket');
      link.href = downloadPath(ticket);
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
    } catch (issue) {
      if (operation === request && !closed) error = /** @type {Error} */ (issue).message;
    } finally {
      if (downloadRequest === request) {
        downloadRequest = undefined;
        if (!closed) render();
      }
    }
  }

  /** @param {Receipt} next */
  function accept(next) {
    if (snapshot && !working.has(snapshot.state) && working.has(next.state)) return;
    snapshot = next;
    if (closed || !next.filename || !operation || automaticDownload === operation) return;
    automaticDownload = operation;
    void downloadFile(operation, next.filename);
  }

  function render() {
    const available = source();
    const active = working.has(snapshot?.state);
    const hint = !available && !active && !pending ? unavailable() : undefined;
    /** @type {Partial<Record<string, string>>} */
    const messages = {
      arming: 'ממתין לפריים מפתח…',
      recording: snapshot?.audio ? 'מקליט' : 'מקליט וידאו בלבד',
      finalizing: 'שומר הקלטה…',
      ready: 'ההקלטה נשמרה',
      partial: 'נשמרה הקלטה חלקית',
      failed: 'ההקלטה נכשלה',
    };
    const message = messages[snapshot?.state ?? ''] ?? (pending ? 'מתחיל הקלטה…' : '');
    const issue = error || snapshot?.reason;
    const note = issue ? (warnings[issue] ?? 'אירעה תקלה בהקלטה.') : '';
    show({
      hidden: !available && !active && !pending && !hint,
      disabled: pending || snapshot?.state === 'finalizing',
      unavailable: Boolean(hint),
      active,
      label: active ? 'עצור הקלטה' : label,
      description: hint ?? (available && !available.audio && !active ? 'שמע מקור אינו זמין' : undefined),
      open: Boolean(snapshot || error || pending),
      message: [message, note].filter(Boolean).join(' · '),
      time: snapshot?.durationMs ? elapsed(snapshot.durationMs) : '',
      file: Boolean(snapshot?.filename),
      downloading: Boolean(operation && downloadRequest === operation),
    });
  }

  function schedule() {
    clearTimeout(timer);
    if (closed || !working.has(snapshot?.state)) return;
    timer = setTimeout(
      async () => {
        const request = operation;
        if (!request) return;
        const { generation } = request;
        // While the recording moves, neither of its sources answers for it.
        const settled = () => !moving && request.generation === generation;
        try {
          await moving;
          const next = await call('status', presented(request));
          if (operation !== request || closed || pending) return;
          if (!settled()) return schedule();
          error = undefined;
          accept(next);
        } catch (issue) {
          if (operation === request && !closed && settled()) error = /** @type {Error} */ (issue).message;
        }
        if (operation === request && !closed) {
          render();
          schedule();
        }
      },
      error ? 2000 : 650,
    );
  }

  async function stop() {
    if (!operation || (!pending && !working.has(snapshot?.state))) return;
    const request = operation;
    if (stopping?.request === request) return stopping.result;
    /** @type {{request: Operation, result: Promise<void>}} */
    const current = {
      request,
      result: (moving ? moving.then(() => call('stop', request, true)) : call('stop', presented(request), true))
        .then(next => {
          if (operation === request) accept(next);
        })
        .catch(issue => {
          if (operation === request) error = /** @type {Error} */ (issue).message;
        })
        .finally(() => {
          if (stopping === current) stopping = undefined;
          if (operation === request && !closed) {
            render();
            schedule();
          }
        }),
    };
    stopping = current;
    return current.result;
  }

  /** The same picture goes on from another source, and the recording with it. */
  function follow() {
    const next = source();
    const request = operation;
    if (closed || !next || !request || pending || moving || stopping?.request === request) return void stop();
    if (!working.has(snapshot?.state)) return;
    const { generation, mediaMs } = next;
    const current = call('follow', { ...request, previous: request.generation, generation, mediaMs })
      .then(receipt => {
        Object.assign(request, { generation, mediaMs });
        if (operation === request) accept(receipt);
      })
      // What was recorded until now is kept.
      .catch(() => void stop())
      .finally(() => {
        if (moving === current) moving = undefined;
      });
    moving = current;
  }

  /** The person pressed the recording button: a recording starts, or the present one ends. */
  async function press() {
    if (closed || pending) return;
    if (working.has(snapshot?.state)) {
      await stop();
      return;
    }
    const available = source();
    if (!available) return;
    /** @type {Operation} */
    const request = {
      id: crypto.randomUUID(),
      tab,
      camera: available.camera,
      view: available.view,
      generation: available.generation,
      audio: includeAudio(),
      mediaMs: available.mediaMs,
    };
    operation = request;
    error = snapshot = undefined;
    pending = true;
    render();
    try {
      const next = await call('start', request).catch(issue => {
        if (!retryStart) throw issue;
        if (closed || source()?.generation !== request.generation) throw new Error('recordingSourceChanged');
        return call('start', request);
      });
      if (operation === request) accept(next);
      if (closed || source()?.generation !== request.generation) await stop();
    } catch (issue) {
      error = /** @type {Error} */ (issue).message;
      void call('stop', request, true).catch(() => {});
    } finally {
      pending = false;
      if (!closed) {
        render();
        schedule();
      }
    }
  }

  function download() {
    if (closed || !operation || !snapshot?.filename || downloadRequest === operation) return;
    void downloadFile(operation, snapshot.filename);
  }

  return {
    render,
    press,
    download,
    stop,
    follow,
    /** Whether something is recorded now. */
    get active() {
      return pending || working.has(snapshot?.state);
    },
    suspend() {
      closed = true;
      clearTimeout(timer);
      void stop();
    },
    resume() {
      closed = false;
      render();
      schedule();
    },
  };
}
