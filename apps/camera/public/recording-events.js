// What the viewer presses and what the video element reports.
import { boundaryTolerance } from './archive-window.js';
import { cameraErrors } from './camera-http.js';
import { slowScanMessage } from './recording-playback.js';
import { waitingMessage } from './recording-state.js';

const boundaryFrameLookback = 0.25; // A final frame precedes the exclusive source end.

/**
 * Follows the video, and returns what the buttons beside it do.
 * @param {import('./recording-parts.js').Player} player
 * @returns {import('./recording-parts.js').PlayerControls}
 */
export function bindPlayerEvents(player) {
  const {
    state,
    video,
    show,
    status,
    lifetime,
    capture,
    onSeek,
    onEnded,
    onStopped,
    onFailure,
    onReadStalled,
    onTogglePlayback,
    onChooseSpeed,
  } = player;
  const {
    showBufferedGap,
    resumeFilledGap,
    refreshDecoderRecovery,
    interruptDecoderRecovery,
    invalidatePresentedFrame,
    bufferedThrough,
  } = player.recovery;

  /**
   * @template {keyof HTMLMediaElementEventMap} T
   * @param {T} name
   * @param {() => void} listener
   */
  const listen = (name, listener) => video.addEventListener(name, listener, { signal: lifetime.signal });

  // The button that continues after a gap or after a decoder that stopped.
  function recover() {
    if (!state.clip) return;
    if (state.decoderRecovery) {
      // An eviction or append may change the available action between
      // rendering the button and the click. Never reinterpret a click as a skip.
      if (refreshDecoderRecovery()) return;
      const target = state.decoderRecovery.replay ? state.decoderRecovery.from : state.decoderRecovery.to;
      state.decoderRecovery = undefined;
      state.wantsPlay = true;
      if (!player.seekBuffered(state.clip.start + state.startOffset + target * state.mediaSpeed)) {
        state.wantsPlay = false;
        player.renderIntent();
        status.text = 'טווח ההמשך כבר אינו זמין במאגר. בחרו נקודת זמן או המשיכו מהמיקום הנוכחי.';
      }
      return;
    }
    if (state.sourceGap !== undefined) {
      const instant = state.clip.start + state.startOffset + state.sourceGap.to * state.mediaSpeed;
      state.wantsPlay = true;
      if (!player.seekBuffered(instant)) {
        state.sourceGap = undefined;
        player.renderIntent();
        onSeek(instant);
      }
      return;
    }
  }

  function togglePlayback() {
    onTogglePlayback?.();
    if (!state.clip && state.retryAt !== undefined) {
      state.wantsPlay = true;
      player.renderIntent();
      onSeek(state.retryAt, { sameMoment: true });
      return;
    }
    if ((video.ended || (!state.readyToPlay && state.request?.signal.aborted)) && state.clip) {
      state.wantsPlay = true;
      player.renderIntent();
      onSeek(
        state.retryAt ??
          (video.ended && !state.continuous ? state.clip.start : state.clip.start + player.currentOffset()),
      );
      return;
    }
    state.wantsPlay = !state.wantsPlay;
    player.renderIntent();
    if (!state.wantsPlay) {
      interruptDecoderRecovery();
      player.playbackDiagnostic('user-pause');
      state.scanRefilling = false;
      player.pauseVideo();
    } else if (state.readyToPlay) player.playVideo();
  }

  function toggleSound() {
    state.soundOn = video.muted;
    state.autoplayMuted = false;
    player.syncSound();
    if (state.soundOn && state.wantsPlay && state.readyToPlay) player.playVideo();
  }

  /** @param {number} level */
  function setVolume(level) {
    video.volume = level;
    show({ volume: level });
  }

  // Reports where viewing ended. An end that was not shown on the screen is not a verified one.
  function ended() {
    if (!video.ended || !state.clip) return;
    const at = player.stoppedAt();
    capture.carry(at);
    if (state.interrupted) {
      state.interrupted = false;
      state.retryAt ??= at;
      if (state.retryAt !== undefined && onReadStalled(state.retryAt, { timedOut: false })) return;
      capture.drop();
      state.wantsPlay = false;
      player.renderIntent();
      status.text = 'הקריאה מהכרטיס נקטעה. לחצו על נגן כדי להמשיך מאותה נקודה.';
      onFailure(status.text);
      return;
    }
    let result = state.completed;
    state.completed = undefined;
    if (
      result?.verifiedEnd !== undefined &&
      state.mediaSpeed === 1 &&
      (!state.readyToPlay ||
        video.seeking ||
        state.decoderRecovery ||
        state.lastPresented === undefined ||
        state.lastPresented < result.verifiedEnd - boundaryFrameLookback ||
        state.lastPresented > result.verifiedEnd + boundaryTolerance)
    ) {
      result = { unverified: true, nextCandidate: result.verifiedEnd };
    }
    if (result?.unverified) state.retryAt ??= at;
    if (window.homehubArchiveDiagnostics === true) {
      const reason = result?.unverified
        ? 'unverified'
        : result?.gapStart !== undefined
          ? 'source-gap'
          : result?.verifiedEnd !== undefined
            ? 'verified-boundary'
            : 'unknown';
      video.dispatchEvent(
        new CustomEvent('homehub-archive-measurement', {
          detail: { stage: 'presentation-end', reason },
        }),
      );
    }
    if (!result || !onEnded(result)) {
      capture.drop();
      state.wantsPlay = false;
      player.renderIntent();
      onStopped();
    }
  }

  listen('seeking', () => {
    if (state.captureSource?.mediaMs !== undefined) capture.interrupt();
    if (state.sourceGap) state.sourceGap.interrupted = true;
    invalidatePresentedFrame();
  });
  listen('seeked', () => {
    if (state.decoderRecovery?.phase !== 'seeking' || state.request?.signal.aborted) return;
    const { from, to } = state.decoderRecovery;
    if (
      !state.wantsPlay ||
      document.hidden ||
      !bufferedThrough(from, to) ||
      Math.abs(video.currentTime - from) > 0.08
    ) {
      interruptDecoderRecovery();
      return;
    }
    state.decoderRecovery.phase = 'playing';
    player.playVideo();
  });
  for (const event of /** @type {const} */ (['timeupdate', 'play', 'pause', 'ended']))
    listen(event, () => player.update());
  listen('timeupdate', () => player.keepReserve());
  listen('waiting', () => {
    if (state.speed > 1 && state.wantsPlay && state.readyToPlay && !state.streamFinished && !video.seeking) {
      // A queued waiting event may arrive after an append has already restored
      // future data. Do not pause a healthy decoder because of that old event.
      if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      showBufferedGap();
      if (state.sourceGap !== undefined) return;
      player.playbackDiagnostic('scan-buffering');
      state.scanRefilling = true;
      player.pauseVideo();
      player.setPlaybackRate();
      status.text = slowScanMessage;
      return;
    }
    clearTimeout(state.waitingTimer);
    const waitingRequest = state.request;
    state.waitingTimer = setTimeout(() => {
      if (waitingRequest !== state.request || waitingRequest?.signal.aborted) return;
      showBufferedGap();
      if (
        state.wantsPlay &&
        state.readyToPlay &&
        !status.text &&
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      ) {
        status.text = waitingMessage;
      }
    }, 450);
  });
  listen('canplay', resumeFilledGap);
  listen('playing', () => {
    state.scanRefilling = false;
  });
  for (const event of /** @type {const} */ (['playing', 'pause']))
    listen(event, () => {
      clearTimeout(state.waitingTimer);
      if (status.text === waitingMessage) status.text = '';
    });
  listen('ended', ended);
  listen('error', () => {
    if (!state.request || state.request.signal.aborted || !video.error) return;
    capture.retire();
    const at = player.stoppedAt();
    state.request.abort();
    if (at !== undefined && onReadStalled(at, { timedOut: false })) return;
    state.retryAt = at;
    state.wantsPlay = false;
    player.renderIntent();
    status.text = cameraErrors.clipIncomplete ?? '';
    onFailure(status.text);
  });
  for (const event of /** @type {const} */ (['loadedmetadata', 'loadeddata', 'progress', 'canplay', 'seeked']))
    listen(event, () => {
      player.applySeek();
      player.rejectUncoveredSeek();
      player.showFrame();
      player.playVideo();
      player.update();
    });
  return {
    togglePlayback,
    recover,
    toggleSound,
    setVolume,
    chooseSpeed(rate) {
      if (rate === state.speed) return;
      player.chooseSpeed(rate);
      onChooseSpeed?.();
    },
    record: capture.record,
    download: capture.download,
  };
}
