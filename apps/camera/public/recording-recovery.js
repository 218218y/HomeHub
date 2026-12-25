// Keeps the picture moving, or says why it stopped: a real gap in the recording, a frozen decoder, or a read that
// delivers nothing. It never jumps over recorded time by itself.
import { boundaryTolerance } from './archive-window.js';
import { gapMessage, recoveringMessage } from './recording-state.js';

const bufferedGapLookahead = 0.25; // The decoder can stall before the end of the current range.

/**
 * @param {{
 *   state: import('./recording-state.js').PlayerState, video: HTMLVideoElement, status: HTMLElement,
 *   speed: {value: number}, capture: import('./recording-capture.js').Capture, firstFrameDeadlineMs: number,
 *   renderIntent: () => void, pauseVideo: () => void, playVideo: () => void,
 *   recoverRead: (controller: AbortController | undefined, at: number, reason: string) => void,
 *   playbackDiagnostic: (reason: string, detail?: object) => void
 * }} player
 */
export function playbackRecovery({
  state,
  video,
  status,
  speed,
  capture,
  firstFrameDeadlineMs,
  renderIntent,
  pauseVideo,
  playVideo,
  recoverRead,
  playbackDiagnostic,
}) {
  function showBufferedGap() {
    if (
      !state.absoluteMediaClock ||
      !state.wantsPlay ||
      !state.readyToPlay ||
      video.seeking ||
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ||
      state.sourceGap !== undefined ||
      state.decoderRecovery !== undefined
    )
      return;
    const range = Array.from({ length: video.buffered.length }, (_, index) => index).find(
      index => video.buffered.start(index) > video.currentTime + boundaryTolerance,
    );
    if (range === undefined || range === 0) return;
    const previousEnd = video.buffered.end(range - 1);
    if (
      video.currentTime < video.buffered.start(range - 1) ||
      previousEnd - video.currentTime > bufferedGapLookahead ||
      video.buffered.start(range) - previousEnd <= boundaryTolerance
    )
      return;
    pauseVideo();
    state.sourceGap = {
      from: previousEnd,
      to: video.buffered.start(range),
      cursor: video.currentTime,
      interrupted: document.hidden,
    };
    playbackDiagnostic('buffered-gap', { from: state.sourceGap.from, to: state.sourceGap.to });
    renderIntent();
    status.textContent = gapMessage;
  }

  function resumeFilledGap() {
    if (!state.request || state.request.signal.aborted) return;
    refreshDecoderRecovery();
    tryDecoderRecovery();
    if (
      !state.sourceGap ||
      document.hidden ||
      !state.readyToPlay ||
      video.seeking ||
      video.ended ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
    )
      return;
    const { cursor, from, to, interrupted } = state.sourceGap;
    const at = video.currentTime;
    // Cover the paused position and both edges in the same buffered range.
    // Edge can stay in HAVE_CURRENT_DATA while paused even after the ranges
    // join. Try playing from that position without a seek or clock change.
    if (Math.abs(at - cursor) > 0.015 || !bufferedThrough(Math.min(at, from), Math.max(at, to))) return;
    state.sourceGap = undefined;
    if (interrupted) state.wantsPlay = false;
    if (status.textContent === gapMessage) status.textContent = '';
    playbackDiagnostic('buffered-gap-filled', { from, to });
    renderIntent();
    playVideo();
  }

  /** @param {number} from @param {number} to */
  function bufferedThrough(from, to) {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= from && ranges.end(i) > to) return true;
    }
    return false;
  }

  function refreshDecoderRecovery() {
    if (!state.decoderRecovery || state.decoderRecovery.phase) return false;
    const { from, to } = state.decoderRecovery;
    const replay = bufferedThrough(from, to);
    if (state.decoderRecovery.replay === replay) return false;
    state.decoderRecovery.replay = replay;
    state.decoderRecovery.action = replay
      ? 'נגן מהתמונה האחרונה'
      : state.decoderRecovery.contiguous
        ? undefined
        : 'דלג לטווח הבא';
    const seconds = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 }).format(to - from);
    status.textContent = replay
      ? 'אפשר לחדש מהתמונה האחרונה שהוצגה.'
      : state.decoderRecovery.contiguous
        ? 'הטווח כבר אינו זמין במאגר. בחרו שוב נקודת זמן.'
        : `הניגון נתקע. אפשר לדלג כ־${seconds} שניות לטווח הבא שבמאגר.`;
    renderIntent();
    return true;
  }

  function tryDecoderRecovery() {
    const recovery = state.decoderRecovery;
    if (
      !recovery?.replay ||
      recovery.phase ||
      recovery.interrupted ||
      !state.request ||
      state.request.signal.aborted ||
      !state.wantsPlay ||
      document.hidden ||
      video.seeking ||
      video.ended ||
      !state.readyToPlay ||
      Number(speed.value) > 1 ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      (state.lastAutomaticRecovery !== undefined && recovery.from <= state.lastAutomaticRecovery + 0.25) ||
      !bufferedThrough(recovery.from, recovery.to)
    )
      return;
    state.lastAutomaticRecovery = recovery.from;
    pauseVideo();
    recovery.phase = Math.abs(video.currentTime - recovery.from) > 0.015 ? 'seeking' : 'playing';
    status.textContent = recoveringMessage;
    renderIntent();
    playbackDiagnostic('decoder-recovery-start', { from: recovery.from, to: recovery.to });
    recovery.started = performance.now();
    recovery.timer = setTimeout(() => {
      if (state.decoderRecovery === recovery) interruptDecoderRecovery();
    }, 2200);
    if (recovery.phase === 'playing') {
      playVideo();
      return;
    }
    try {
      video.currentTime = recovery.from;
    } catch {
      interruptDecoderRecovery();
    }
  }

  function interruptDecoderRecovery() {
    if (!state.decoderRecovery) return;
    state.decoderRecovery.interrupted = true;
    if (!state.decoderRecovery.phase) return;
    clearTimeout(state.decoderRecovery.timer);
    state.decoderRecovery.phase = state.decoderRecovery.replay = undefined;
    pauseVideo();
    refreshDecoderRecovery();
    playbackDiagnostic('decoder-recovery-stopped', { from: state.decoderRecovery.from, to: state.decoderRecovery.to });
  }

  /** @param {AbortSignal} signal @param {boolean} monitorGaps */
  function watchFrames(signal, monitorGaps) {
    if (typeof video.requestVideoFrameCallback !== 'function') return;
    let frameCallback = 0;
    /** @type {{wall: number, media: number} | undefined} */
    let lastFrame;
    let revision = 0;
    function schedule() {
      const scheduledRevision = revision;
      frameCallback = video.requestVideoFrameCallback((now, frame) => {
        if (signal.aborted || scheduledRevision !== revision) return;
        if (state.readyToPlay && state.clip && !video.seeking && Number.isFinite(frame.mediaTime)) {
          lastFrame = { wall: now, media: frame.mediaTime };
          state.lastPresented = state.clip.start + state.startOffset + frame.mediaTime * state.mediaSpeed;
          if (state.captureSource && !document.hidden) {
            if (state.captureEnd !== undefined && frame.mediaTime >= state.captureEnd) capture.retire();
            else {
              const first = state.captureSource.mediaMs === undefined;
              state.captureSource.mediaMs = Math.max(0, Math.round(frame.mediaTime * 1000));
              if (first) capture.render();
            }
          }
          if (state.decoderRecovery?.phase === 'playing' && frame.mediaTime > state.decoderRecovery.from + 0.015) {
            if (
              frame.mediaTime <= state.decoderRecovery.from + 0.25 &&
              !video.paused &&
              state.wantsPlay &&
              !document.hidden
            ) {
              clearTimeout(state.decoderRecovery.timer);
              playbackDiagnostic('decoder-recovered', {
                from: state.decoderRecovery.from,
                to: frame.mediaTime,
                elapsedMs: Math.round(now - (state.decoderRecovery.started ?? now)),
              });
              state.decoderRecovery = undefined;
              if (status.textContent === recoveringMessage) status.textContent = '';
              renderIntent();
            } else interruptDecoderRecovery();
          }
        }
        if (!signal.aborted && scheduledRevision === revision) schedule();
      });
    }
    function restart() {
      revision++;
      lastFrame = undefined;
      video.cancelVideoFrameCallback(frameCallback);
      schedule();
    }
    state.restartFrameWatch = restart;
    schedule();
    /** @type {{wall: number, end: number} | undefined} */
    let refill;
    // A scan waits for its buffer while paused. A read that adds nothing to it
    // is replaced from the last picture, as an ordinary stalled read is.
    /** @param {number} now */
    function watchRefill(now) {
      const waiting =
        Number(speed.value) > 1 &&
        state.wantsPlay &&
        state.readyToPlay &&
        !state.streamFinished &&
        !state.held &&
        !document.hidden &&
        !video.seeking &&
        state.sourceGap === undefined &&
        (video.paused || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA);
      if (!waiting || !state.clip) {
        refill = undefined;
        return;
      }
      const end = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
      if (!refill || end > refill.end) refill = { wall: now, end };
      else if (now - refill.wall >= firstFrameDeadlineMs) {
        refill = undefined;
        const at = state.lastPresented ?? state.clip.start + state.startOffset + video.currentTime * state.mediaSpeed;
        recoverRead(state.request, at, 'scan-stalled');
      }
    }
    const monitor = setInterval(() => {
      const now = performance.now();
      watchRefill(now);
      if (
        document.hidden ||
        !state.wantsPlay ||
        !state.readyToPlay ||
        video.ended ||
        video.paused ||
        video.seeking ||
        state.sourceGap !== undefined ||
        state.decoderRecovery !== undefined ||
        Number(speed.value) > 1
      ) {
        lastFrame = undefined;
        return;
      }
      if (lastFrame === undefined || now - lastFrame.wall < 2000 / Math.min(1, video.playbackRate)) return;
      // The playback clock can advance past a frozen picture. Base explicit
      // recovery on the last presented frame, not that clock.
      const at = lastFrame.media;
      const continuation = Math.max(at + 0.4, video.currentTime);
      if (bufferedThrough(at, continuation)) {
        state.decoderRecovery = { from: at, to: continuation, contiguous: true };
        pauseVideo();
        refreshDecoderRecovery();
        tryDecoderRecovery();
        return;
      }
      // A stalled read with no subsequent buffer range can otherwise remain
      // in "waiting" for the entire multi-minute producer deadline.
      if (
        state.clip &&
        now - lastFrame.wall >= firstFrameDeadlineMs &&
        !state.streamFinished &&
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
        !Array.from({ length: video.buffered.length }, (_, i) => video.buffered.start(i)).some(
          start => start > at + boundaryTolerance,
        )
      ) {
        recoverRead(state.request, state.clip.start + state.startOffset + at * state.mediaSpeed, 'stream-stalled');
        return;
      }
      if (!monitorGaps || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      for (let i = 1; i < video.buffered.length; i++) {
        const start = video.buffered.start(i);
        if (
          at < video.buffered.start(i - 1) ||
          at > video.buffered.end(i - 1) ||
          start <= at ||
          start - video.buffered.end(i - 1) <= boundaryTolerance ||
          video.buffered.end(i) - start < 0.15
        )
          continue;
        const to = start + 0.04;
        state.decoderRecovery = { from: at, to };
        playbackDiagnostic('decoder-stall', { from: at, to });
        pauseVideo();
        refreshDecoderRecovery();
        break;
      }
    }, 250);
    signal.addEventListener(
      'abort',
      () => {
        clearInterval(monitor);
        clearTimeout(state.decoderRecovery?.timer);
        video.cancelVideoFrameCallback(frameCallback);
        if (state.restartFrameWatch === restart) state.restartFrameWatch = undefined;
      },
      { once: true },
    );
  }

  function invalidatePresentedFrame() {
    state.lastPresented = undefined;
    state.restartFrameWatch?.();
  }

  return {
    showBufferedGap,
    resumeFilledGap,
    refreshDecoderRecovery,
    interruptDecoderRecovery,
    watchFrames,
    invalidatePresentedFrame,
    bufferedThrough,
  };
}
