// Reads a recording from the camera into the player: one response for each window of up to five minutes, joined
// into one picture only when every part of the join is proven.
import { archiveBoundary } from './archive-coverage.js';
import { waitForMedia } from './archive-media-lifecycle.js';
import { archivePrefetchLead, archiveWindowSeconds } from './archive-scan-buffer.js';
import { mediaChunks } from './archive-stream.js';
import { boundaryTolerance, identicalInit, nextWindow, verifiedWindow } from './archive-window.js';
import { cameraErrors, checked, passingFailure } from './camera-http.js';
import { waitingMessage } from './recording-state.js';

/**
 * @typedef {import('./recording-state.js').Batch} Batch
 * @typedef {import('./archive-stream.js').Completion} Completion
 * @typedef {Uint8Array<ArrayBuffer>} Chunk
 * @typedef {ReturnType<typeof describeWindow>} WindowInfo
 * @typedef {(url: URL, options?: RequestInit) => Promise<Response>} ReadRecording fetch, or a reader in its place
 */

const archiveBackBuffer = 45; // Source seconds retained for short backward seeks.
const provisionalLimit = 16 * 1024 * 1024; // Match the Camera Device whole-file budget.
const wholeFileLimit = 256 * 1024 * 1024;

// Measurements for the qualification tools. A page of a viewer never turns them on.
/** @param {HTMLVideoElement} video */
function archiveTrace(video) {
  if (window.homehubArchiveDiagnostics !== true) return undefined;
  const generation = crypto.randomUUID();
  /** @type {string | undefined} */
  let traceId;
  /** @type {Record<string, unknown> | undefined} */
  let diagnosedReport;
  let measurementWindow = 0;
  let consumedMediaBytes = 0;
  let reportConsumptionAt = 0;

  /** @param {string} stage @param {object} detail */
  function emit(stage, detail) {
    video.dispatchEvent(
      new CustomEvent('homehub-archive-measurement', {
        detail: { stage, generation, traceId, measurementWindow, ...detail },
      }),
    );
  }

  return {
    emit,
    startWindow() {
      measurementWindow++;
      traceId = undefined;
    },
    /** @param {Response} response */
    correlate(response) {
      try {
        const id = JSON.parse(response.headers.get('X-Camera-Archive-Decision') ?? 'null')?.id;
        if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) traceId = id;
      } catch {
        /* Leave the request uncorrelated if the header is unavailable. */
      }
    },
    /** @param {number} bytes */
    consume(bytes) {
      consumedMediaBytes += bytes;
      const now = performance.now();
      if (now >= reportConsumptionAt) {
        emit('consumed', { bytes: consumedMediaBytes });
        reportConsumptionAt = now + 1000;
      }
    },
    /** @param {Completion | undefined} completion */
    finish(completion) {
      if (completion) emit('bytes', { bytes: completion.bytes ?? 0 });
      emit('consumed', { bytes: consumedMediaBytes });
    },
    /** @param {Completion | undefined} completion @param {Batch} batch @param {number} [windowEnd] @param {number} [batchOffset] */
    receipt(completion, batch, windowEnd, batchOffset = 0) {
      const report = completion?.report;
      if (!report || diagnosedReport === report) return;
      diagnosedReport = report;
      if (Number.isSafeInteger(windowEnd))
        emit('source-receipt', {
          receipt: report,
          start: batch.start,
          end: windowEnd,
          offset: Math.round(batchOffset * 1000),
          outcome: { terminal: completion?.terminal, next: completion?.next ?? null },
        });
      if (report.timing) emit('timing', { timing: report.timing });
      if (report.inputEvidence) emit('input', { evidence: report.inputEvidence });
      if (report.nativeStop) emit('producer-stop', { stop: report.nativeStop });
    },
    // Borders between the camera's own files, on the clock of the picture.
    /** @param {WindowInfo} info @param {Batch} batch @param {number} from */
    borders({ nativeBorders, batchSpeed, batchOffset, windowEnd }, batch, from) {
      if (!nativeBorders || batchSpeed !== 1 || !/^[1-9]\d{0,2}(,[1-9]\d{0,2}){0,298}$/.test(nativeBorders)) return;
      const offsets = nativeBorders.split(',').map(Number);
      if (
        offsets.every((value, index) => value > (offsets[index - 1] ?? batchOffset) && value < windowEnd - batch.start)
      )
        emit('native-borders', { borders: offsets.map(value => from + value - batchOffset) });
    },
  };
}

// What the headers of a window declare.
/** @param {Response} response @param {Batch} batch @param {boolean} continuous */
function describeWindow({ headers }, batch, continuous) {
  const offsetMs = headers.get('X-Camera-Start-Offset') ?? '0';
  const compression = Number(headers.get('X-Camera-Media-Speed'));
  const batchSpeed = compression === 4 || compression === 16 ? compression : 1;
  const declaredEnd = Number(headers.get('X-Camera-Run-End'));
  return {
    validOffset: /^\d{1,6}$/.test(offsetMs),
    batchOffset: Number(offsetMs) / 1000,
    batchSpeed,
    batchClientRate: batchSpeed === 1 && headers.get('X-Camera-Rate-Mode') === 'client',
    framed: Boolean(headers.get('X-Camera-Video-Type')),
    type: headers.get('X-Camera-Video-Type') || headers.get('Content-Type'),
    absoluteClock: headers.get('X-Camera-Source-Clock') === 'absolute',
    monitorGaps: headers.get('X-Camera-Archive-Media-Trial') === '1',
    sourceId: headers.get('X-Camera-Recording-Source'),
    nextHeader: continuous ? headers.get('X-Camera-Next-Window') : null,
    nativeBorders: headers.get('X-Camera-Native-Borders'),
    detailedReceipt: headers.get('X-Camera-Archive-Receipt-Version') === '2',
    windowEnd:
      continuous &&
      Number.isSafeInteger(declaredEnd) &&
      declaredEnd > batch.start + batch.duration &&
      declaredEnd - batch.start <= archiveWindowSeconds(batchSpeed)
        ? declaredEnd
        : batch.start + batch.duration,
  };
}

// Why a further window cannot continue the same picture.
/**
 * @param {WindowInfo} info @param {Batch} batch
 * @param {{type: string | undefined, mediaSpeed: number, origin: number, buffered: TimeRanges}} picture
 */
function joinProblem(info, batch, { type, mediaSpeed, origin, buffered }) {
  if (!info.framed || info.type !== type) return 'type-mismatch';
  if (batch.progressive && !info.absoluteClock) return 'source-clock-unproven';
  if (info.batchSpeed !== mediaSpeed) return 'speed-mismatch';
  if (!info.validOffset) return 'invalid-offset';
  if (!buffered.length) return 'empty-buffer';
  if (Math.abs(origin - buffered.end(buffered.length - 1)) > boundaryTolerance) return 'buffer-boundary';
  return undefined;
}

/** @param {AsyncIterable<Chunk>} chunks @param {AbortSignal} signal @param {string} type */
async function wholeFile(chunks, signal, type) {
  /** @type {Chunk[]} */
  const parts = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > wholeFileLimit) throw new Error(cameraErrors.clipTooLarge);
    parts.push(chunk);
  }
  signal.throwIfAborted();
  const file = new Blob(parts, { type });
  if (!file.size) throw new Error(cameraErrors.clipIncomplete);
  return file;
}

// A window that was not promised as a continuation is held until its end is verified.
/**
 * @param {AsyncIterable<Chunk>} chunks @param {Completion} completion
 * @param {{signal: AbortSignal, owner: AbortSignal, probation: AbortSignal | undefined}} signals
 * @returns {Promise<{held: Chunk[], reason: string | undefined}>}
 */
async function holdWindow(chunks, completion, { signal, owner, probation }) {
  /** @type {Chunk[]} */
  const held = [];
  let size = 0;
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > provisionalLimit || (completion.bytes ?? 0) > provisionalLimit)
        return { held, reason: 'probation-capacity' };
      held.push(chunk);
    }
    signal.throwIfAborted();
  } catch (error) {
    if (owner.aborted) throw error;
    return { held, reason: probation?.aborted ? 'probation-deadline' : 'probation-interrupted' };
  }
  return { held, reason: undefined };
}

/** @param {Error} error @param {boolean} typeError */
function failureText({ name, message }, typeError) {
  if (name === 'TimeoutError') return cameraErrors.timedOut ?? message;
  if (name === 'QuotaExceededError') return 'מאגר הניגון מלא. נסו להפעיל מחדש מהנקודה הנוכחית.';
  return typeError ? (cameraErrors.clipIncomplete ?? message) : message;
}

/**
 * @param {{
 *   state: import('./recording-state.js').PlayerState, video: HTMLVideoElement,
 *   show: import('./recording-parts.js').ShowPlayer, status: import('./recording-parts.js').PlayerStatus,
 *   capture: import('./recording-capture.js').Capture,
 *   fetcher: ReadRecording, recovery: Pick<ReturnType<typeof import('./recording-recovery.js').playbackRecovery>,
 *     'showBufferedGap' | 'resumeFilledGap' | 'watchFrames'>,
 *   renderIntent: () => void, setPlaybackRate: () => void, playVideo: () => void, applySeek: () => void,
 *   rejectUncoveredSeek: () => void, update: () => void, onFailure: (message: string | null) => void,
 *   resumeRead: (at: number) => boolean
 * }} player
 */
export function recordingSource({
  state,
  video,
  show,
  status,
  capture,
  fetcher,
  recovery: { showBufferedGap, resumeFilledGap, watchFrames },
  renderIntent,
  setPlaybackRate,
  playVideo,
  applySeek,
  rejectUncoveredSeek,
  update,
  onFailure,
  resumeRead,
}) {
  // Keeps the player's buffer within what the browser allows.
  /** @param {SourceBuffer} target */
  function mediaBuffer(target) {
    let trimmedTo = 0;

    /** @param {AbortSignal} signal */
    async function trim(signal, onQuota = false) {
      const { clip, mediaSpeed, startOffset, lastPresented } = state;
      const played =
        state.decoderRecovery?.from ??
        (state.absoluteMediaClock && clip && lastPresented !== undefined
          ? (lastPresented - clip.start - startOffset) / mediaSpeed
          : video.currentTime);
      const before = Math.max(0, played - (onQuota ? 5 : archiveBackBuffer / mediaSpeed));
      if (before <= trimmedTo + (onQuota ? 0.5 : 15) || !target.buffered.length || target.buffered.start(0) >= before)
        return false;
      await waitForMedia(target, 'updateend', signal, () => target.remove(0, before));
      signal.throwIfAborted();
      trimmedTo = before;
      return true;
    }

    return {
      target,
      /** @param {Chunk} chunk @param {AbortSignal} signal */
      async append(chunk, signal) {
        try {
          await waitForMedia(target, 'updateend', signal, () => target.appendBuffer(chunk));
        } catch (error) {
          const full = /** @type {Error} */ (error).name === 'QuotaExceededError';
          if (!full || !(await trim(signal, true))) throw error;
          await waitForMedia(target, 'updateend', signal, () => target.appendBuffer(chunk));
        }
        signal.throwIfAborted();
        await trim(signal);
        signal.throwIfAborted();
      },
    };
  }

  /**
   * @param {WindowInfo} info @param {string | undefined} captureCamera @param {string | null} view
   * @param {boolean} framesReported
   */
  function offerCapture({ sourceId, type, batchSpeed }, captureCamera, view, framesReported) {
    if (
      capture.available &&
      captureCamera &&
      view &&
      sourceId &&
      type &&
      type !== 'video/mp4' &&
      batchSpeed === 1 &&
      /^[a-f0-9-]{36}$/.test(sourceId)
    ) {
      state.captureSource = {
        camera: captureCamera,
        view,
        generation: sourceId,
        audio: /(?:flac|opus|mp4a)/i.test(type),
      };
    } else if (captureCamera && framesReported) {
      state.captureHint = 'הקטע הזה אינו זמין להקלטה מתוך הצפייה';
      capture.render();
    }
  }

  /** @param {string | null} type @param {AbortSignal} signal @param {() => void} attaching */
  function openMedia(type, signal, attaching) {
    const Source = window.MediaSource || window.ManagedMediaSource;
    if (!type || !Source?.isTypeSupported(type))
      throw Object.assign(new Error('הדפדפן אינו תומך בפורמט ההקלטה.'), { code: 'unsupported' });
    const source = new Source();
    const opened = waitForMedia(source, 'sourceopen', signal);
    video.disableRemotePlayback = true;
    attaching();
    if (Source === window.ManagedMediaSource) video.srcObject = source;
    else {
      state.objectUrl = URL.createObjectURL(source);
      video.src = state.objectUrl;
    }
    return { source, opened };
  }

  /**
   * @param {{
   *   next: Batch, url: URL, offset: number, reopen: false | (() => Promise<string | undefined>) | undefined,
   *   captureCamera: string | undefined, framesReported: boolean, controller: AbortController
   * }} request
   */
  return async function read({ next, url, offset, reopen, captureCamera, framesReported, controller }) {
    const trace = archiveTrace(video);
    const owner = controller.signal;
    /** @type {MediaSource | undefined} */
    let source;
    /** @type {ReturnType<typeof mediaBuffer> | undefined} */
    let buffer;
    /** @type {Chunk | undefined} */
    let init;
    /** @type {Batch} */
    let batch = next;
    let windowUrl = url;
    /** @type {Completion | undefined} */
    let completion;
    /** @type {ReadableStream<Chunk> | null | undefined} */
    let responseBody;
    let appendStarted = false;
    let previousFetchMs = 0;
    /** @type {string | undefined} */
    let firstType;

    /** @param {AbortSignal} signal @param {boolean} initial */
    async function fetchWindow(signal, initial) {
      const capturing = initial && captureCamera && capture.available && framesReported && state.speed === 1;
      /** @type {RequestInit} */
      const options = { signal, ...(capturing && { headers: { 'X-Camera-Capture-Tab': capture.tab } }) };
      try {
        return await checked(fetcher(windowUrl, options));
      } catch (error) {
        if (/** @type {{code?: string}} */ (error).code !== 'sessionExpired' || !reopen || signal.aborted) throw error;
        status.text = 'מחדש את החיבור להקלטות…';
        const view = await reopen();
        signal.throwIfAborted();
        if (view) {
          url.searchParams.set('view', view);
          windowUrl.searchParams.set('view', view);
        }
        return checked(fetcher(windowUrl, options));
      }
    }

    // The end of a window, on the clock of the received media.
    /** @param {number} end */
    const mediaEnd = end => (end - next.start - state.startOffset) / state.mediaSpeed;

    // A scan window is longer than an ordinary one, but the camera sends it faster.
    // The slowest measured scan needs a third more than its nominal time.
    function windowTimeout() {
      const rate = state.requestedSpeed;
      return Math.max(330, (archiveWindowSeconds(rate) / rate) * 2);
    }

    /** The time one window may take. A window that was not promised must arrive before the picture runs out.
     * @param {boolean} initial */
    function windowDeadline(initial) {
      const playbackSignal = AbortSignal.any([
        owner,
        AbortSignal.timeout((Math.max(batch.duration + 25, state.continuous ? windowTimeout() : 85) + 6) * 1000),
      ]);
      /** @type {AbortSignal | undefined} */
      let probation;
      let signal = playbackSignal;
      if (!initial && !batch.progressive) {
        const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
        const lead = ((end - video.currentTime) / video.playbackRate) * 1000;
        if (lead <= previousFetchMs) return undefined;
        probation = AbortSignal.timeout(Math.ceil(lead));
        signal = AbortSignal.any([playbackSignal, probation]);
      }
      return { playbackSignal, probation, signal };
    }

    /** @param {number} windowEnd */
    function extendProgress(windowEnd) {
      state.clip = { ...next, duration: windowEnd - next.start };
    }

    /**
     * Prepares the picture for the first window. A file that cannot be continued is loaded whole, and the answer is false.
     * @param {WindowInfo} info @param {ReadableStream<Chunk>} body @param {Completion} received
     * @param {number} receiptLimit @param {AbortSignal} signal
     */
    async function openFirst(info, body, received, receiptLimit, signal) {
      const { batchOffset, windowEnd, type } = info;
      offerCapture(info, captureCamera, windowUrl.searchParams.get('view'), framesReported);
      state.absoluteMediaClock = info.absoluteClock;
      watchFrames(owner, state.absoluteMediaClock && info.monitorGaps);
      state.startOffset = batchOffset;
      state.mediaSpeed = info.batchSpeed;
      state.clientRate = info.batchClientRate;
      setPlaybackRate();
      extendProgress(windowEnd);
      const attaching = () =>
        trace?.emit('source', { speed: state.mediaSpeed, sourceAt: next.start + state.startOffset });
      if (type === 'video/mp4') {
        const chunks = mediaChunks(body, info.framed, received, receiptLimit, false, cameraErrors);
        state.objectUrl = URL.createObjectURL(await wholeFile(chunks, signal, type));
        attaching();
        video.src = state.objectUrl;
        if (state.continuous) state.completed = archiveBoundary(batch, windowEnd, offset, received);
        return false;
      }
      const media = openMedia(type, signal, attaching);
      source = media.source;
      await media.opened;
      signal.throwIfAborted();
      buffer = mediaBuffer(source.addSourceBuffer(/** @type {string} */ (type)));
      firstType = /** @type {string} */ (type);
      source.duration = Math.max(0.1, mediaEnd(windowEnd));
      return true;
    }

    /** @param {Completion} received @param {number} windowEnd @param {number} from The first second that was asked for. */
    function reportHoles(received, windowEnd, from) {
      const report = /** @type {import('./archive-coverage.js').Report | undefined} */ (
        /** @type {unknown} */ (received.report)
      );
      if (
        report?.speed === 1 &&
        (report.maxGapMs > 750 ||
          (windowEnd - batch.start) * 1000 - report.lastMs > 1500 ||
          report.firstMs > from * 1000 + 1500)
      ) {
        status.text = 'המצלמה העבירה קטע חלקי או עם פערים.';
      }
    }

    // Reads one window. It returns the next one, or nothing when the picture ends here.
    /** @returns {Promise<Batch | undefined>} */
    async function readWindow() {
      const initial = batch === next;
      trace?.startWindow();
      appendStarted = false;
      const started = performance.now();
      /** @type {number | undefined} */
      let firstMediaMs;
      /** @param {string} reason */
      const refuse = reason => {
        trace?.emit('join', { reason });
        return undefined;
      };

      const deadline = windowDeadline(initial);
      if (!deadline) return refuse('insufficient-probation-lead');
      const { playbackSignal, probation } = deadline;
      let { signal } = deadline;
      let response;
      try {
        response = await fetchWindow(signal, initial);
      } catch (error) {
        if (!owner.aborted && probation?.aborted) return refuse('probation-deadline');
        throw error;
      }
      const body = response.body;
      responseBody = body;
      signal.throwIfAborted();
      if (!body) throw new Error(cameraErrors.clipIncomplete);
      const received = (completion = /** @type {Completion} */ ({}));
      trace?.correlate(response);
      const info = describeWindow(response, batch, state.continuous);
      const { batchOffset, windowEnd, type } = info;
      if (initial && (!info.validOffset || !type)) throw new Error(cameraErrors.clipIncomplete);
      const receiptLimit = trace && info.detailedReceipt ? 4096 : 1024;
      // Work in offsets from the first selected clip, before applying the
      // response's media compression. Independent windows restart at zero.
      const newOrigin = (batch.start - next.start + batchOffset - state.startOffset) / state.mediaSpeed;
      if (!initial) {
        const reason = joinProblem(info, batch, {
          type: firstType,
          mediaSpeed: state.mediaSpeed,
          origin: newOrigin,
          buffered: video.buffered,
        });
        if (reason) {
          refuse(reason);
          await body.cancel();
          return undefined;
        }
      }

      if (initial) {
        if (!(await openFirst(info, body, received, receiptLimit, signal))) return undefined;
      }
      if (!source || !buffer) throw new Error(cameraErrors.clipIncomplete);

      const { nextHeader } = info;
      const { target } = buffer;
      let firstChunk = true;
      /** @type {AsyncIterable<Chunk> | Chunk[]} */
      let chunks = mediaChunks(
        body,
        info.framed,
        received,
        receiptLimit,
        Boolean(nextHeader) || !initial,
        cameraErrors,
      );
      if (!initial && !batch.progressive) {
        const { held, reason: interrupted } = await holdWindow(chunks, received, { signal, owner, probation });
        const reason = interrupted ?? verifiedWindow(windowEnd, received, batch, batchOffset);
        if (reason !== 'validated') return refuse(reason);
        chunks = held;
        signal = playbackSignal;
      }
      const from = initial ? 0 : newOrigin;
      for await (const chunk of chunks) {
        signal.throwIfAborted();
        trace?.consume(chunk.length);
        if (firstChunk) {
          firstChunk = false;
          if (initial) {
            if (nextHeader && chunk.length <= 64 * 1024) init = chunk.slice();
          } else {
            if (!identicalInit(init, chunk)) {
              signal.throwIfAborted();
              return refuse('init-mismatch');
            }
            state.clientRate = state.clientRate && info.batchClientRate;
            target.timestampOffset = newOrigin;
            if (state.captureSource && state.captureEnd === undefined) state.captureEnd = newOrigin;
            extendProgress(windowEnd);
            source.duration = mediaEnd(windowEnd);
          }
        }
        await buffer.append(chunk, signal);
        signal.throwIfAborted();
        if (
          firstMediaMs === undefined &&
          target.buffered.length &&
          target.buffered.end(target.buffered.length - 1) > from
        ) {
          firstMediaMs = performance.now() - started;
        }
        if (!appendStarted) {
          appendStarted = true;
          trace?.emit('append', { from });
          trace?.borders(info, batch, from);
        }
        applySeek();
        owner.throwIfAborted();
        resumeFilledGap();
        if (status.text === waitingMessage) showBufferedGap();
        playVideo();
        update();
      }
      signal.throwIfAborted();
      if (firstChunk) {
        refuse('no-media');
        if (initial) throw new Error(cameraErrors.clipIncomplete);
        return undefined;
      }

      trace?.receipt(received, batch, windowEnd, batchOffset);
      resumeFilledGap();
      reportHoles(received, windowEnd, initial ? offset : 0);
      if (state.continuous)
        state.completed = archiveBoundary(batch, windowEnd, initial ? offset : 0, received, state.mediaSpeed);
      previousFetchMs = performance.now() - started;
      const previousFirstMediaMs = firstMediaMs ?? previousFetchMs;
      const decision = nextWindow(nextHeader, windowEnd, received, batch, batchOffset);
      trace?.emit('terminal', { reason: received.terminal ?? 'unframed' });
      trace?.emit('window', { reason: decision.next && !init ? 'init-missing-or-too-large' : decision.reason });
      if (!state.completed?.verifiedEnd || !decision.next || !init) return undefined;
      trace?.emit('bytes', { bytes: received.bytes ?? 0 });
      completion = undefined;
      while (
        decision.next.progressive &&
        mediaEnd(windowEnd) - video.currentTime > archivePrefetchLead(previousFirstMediaMs) * video.playbackRate
      ) {
        await waitForMedia(video, ['timeupdate', 'ratechange', 'seeked'], owner);
      }
      owner.throwIfAborted();
      return decision.next;
    }

    try {
      /** @type {Batch | undefined} */
      let following;
      while ((following = await readWindow())) {
        batch = following;
        windowUrl = new URL(url);
        windowUrl.pathname = windowUrl.pathname.replace(/\d+$/, String(batch.start));
        windowUrl.searchParams.delete('offset');
      }
      owner.throwIfAborted();
      state.streamFinished = true;
      if (source?.readyState === 'open') source.endOfStream();
      applySeek();
      owner.throwIfAborted();
      playVideo();
      rejectUncoveredSeek();
    } catch (error) {
      if (state.request !== controller || owner.aborted) return;
      const failure = /** @type {Error} */ (error);
      trace?.receipt(completion, batch);
      trace?.emit('terminal', {
        reason: completion?.terminal ?? (failure.name === 'TimeoutError' ? 'timeout' : 'interrupted'),
      });
      state.streamFinished = true;
      state.completed = undefined;
      const endStream = () => {
        try {
          if (source?.readyState === 'open') source.endOfStream();
        } catch {
          /* An append may be ending. */
        }
      };
      if (buffer?.target.updating) buffer.target.addEventListener('updateend', endStream, { once: true });
      else endStream();
      if (batch !== next && !appendStarted) state.retryAt = batch.start;
      controller.abort();
      if (passingFailure(failure)) {
        if (!state.readyToPlay) {
          if (state.clip && resumeRead(state.clip.start + (state.pendingSeek ?? offset))) return;
        } else {
          // The received part plays to its end, and the read resumes from there.
          state.interrupted = true;
          playVideo();
          return;
        }
      }
      if (!state.readyToPlay) {
        state.wantsPlay = false;
        renderIntent();
        show({ prompt: 'ההקלטה לא נטענה' });
      } else playVideo();
      const retry = state.retryAt === undefined ? '' : ' בסוף הקטע אפשר ללחוץ על נגן כדי לנסות שוב.';
      status.text = failureText(failure, error instanceof TypeError) + retry;
      onFailure(status.text);
    } finally {
      // A header/setup failure can occur before a reader takes ownership.
      // Never wait for cancellation of a superseded source before settling UI.
      if (responseBody && !responseBody.locked) void responseBody.cancel().catch(() => {});
      if (state.request === controller) trace?.finish(completion);
    }
  };
}
