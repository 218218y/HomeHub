// Playing and pausing: the speed, the sound, and when enough of the recording has arrived to go on.
import { needsArchiveRead, scanBufferDecision, scanPace } from './archive-scan-buffer.js';
import { waitingMessage } from './recording-state.js';

// Cameras send recordings at their natural rate and go silent for up to a second
// and a half between files. Playing slightly slower until this much is buffered
// lets the picture continue through that silence.
const reserveRate = 0.94;
const reserveLow = 1.2;
const reserveFull = 2;
const scanMessage = 'מכין רצף לצפייה מהירה…';
export const slowScanMessage = 'מאגר הצפייה המהירה התרוקן. הצפייה תימשך כשהמאגר יספיק.';

/** @param {import('./recording-parts.js').Player} player */
export function playbackControls(player) {
  const { state, video, show, status, capture, onSeek } = player;
  const { showBufferedGap, interruptDecoderRecovery } = player.recovery;

  function syncSound() {
    const fast = state.speed > 1;
    video.muted = fast || !state.soundOn || state.autoplayMuted;
    show({ muted: video.muted, silence: fast ? 'fast' : state.autoplayMuted ? 'blocked' : undefined });
  }

  /** @param {number} rate */
  function setSpeed(rate) {
    state.speed = rate;
    show({ speed: rate });
  }

  const chosenRate = () => (state.continuous ? state.continuousRate : state.clipRate);

  function setPlaybackRate() {
    state.buildingReserve = false;
    try {
      video.playbackRate = state.speed / state.mediaSpeed;
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      status.text = 'הדפדפן אינו תומך במהירות שנבחרה.';
    }
  }

  // Only for ordinary single-camera viewing: a shared clock, a scan of full media
  // or a stream that has already arrived keeps its exact rate. A fast reading is never exact, also beside other cameras.
  function keepReserve() {
    const last = video.buffered.length - 1;
    if (state.mediaSpeed > 1) {
      const steady = state.streamFinished || state.held || !state.readyToPlay || last < 0 || video.paused;
      const rate =
        (state.speed / state.mediaSpeed) * (steady ? 1 : scanPace(video.buffered.end(last) - video.currentTime));
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
      return;
    }
    const applies =
      state.continuous &&
      !state.streamFinished &&
      !state.held &&
      !state.sharedClock &&
      state.mediaSpeed === 1 &&
      state.speed === 1 &&
      state.readyToPlay &&
      !state.decoderRecovery &&
      last >= 0 &&
      video.currentTime >= video.buffered.start(last);
    const ahead = applies ? video.buffered.end(last) - video.currentTime : Infinity;
    const building = ahead < (state.buildingReserve ? reserveFull : reserveLow);
    if (building === state.buildingReserve) return;
    state.buildingReserve = building;
    video.playbackRate = building ? reserveRate : state.speed / state.mediaSpeed;
  }

  /** The viewer chose a speed. @param {number} rate @returns Whether the camera is read again for it. */
  function chooseSpeed(rate) {
    if (rate === state.speed) return false;
    capture.interrupt();
    setSpeed(rate);
    capture.render();
    interruptDecoderRecovery();
    if (state.continuous) state.continuousRate = rate;
    else state.clipRate = rate;
    syncSound();
    const readSpeed = Math.max(1, rate);
    const needsNewMedia = needsArchiveRead({
      readSpeed,
      requestedSpeed: state.requestedSpeed,
      mediaSpeed: state.mediaSpeed,
      clientRate: state.clientRate,
      streamFinished: state.streamFinished,
    });
    state.scanRefilling = false;
    if (status.text === scanMessage || status.text === slowScanMessage) status.text = '';
    if (state.clip && state.request && !state.request.signal.aborted && needsNewMedia) {
      const instant = state.clip.start + player.currentOffset();
      player.prepareSeek(true);
      onSeek(instant, { sameMoment: true });
      return true;
    }
    setPlaybackRate();
    playVideo();
    return false;
  }

  function renderIntent() {
    const action = state.decoderRecovery?.phase
      ? undefined
      : (state.decoderRecovery?.action ?? (state.sourceGap !== undefined ? 'המשך אחרי הפער' : undefined));
    show({
      recovery: action,
      playing: state.sharedPlaying ?? state.wantsPlay,
    });
  }

  /** @param {string} reason */
  function playbackDiagnostic(reason, detail = {}) {
    if (window.homehubArchiveDiagnostics !== true) return;
    video.dispatchEvent(
      new CustomEvent('homehub-archive-measurement', {
        detail: {
          stage: 'playback-state',
          reason,
          wantsPlay: state.wantsPlay,
          readyToPlay: state.readyToPlay,
          streamFinished: state.streamFinished,
          ...detail,
        },
      }),
    );
  }

  function pauseVideo() {
    state.playAttempt++;
    video.pause();
  }

  function playVideo() {
    if (
      state.held ||
      !state.clip ||
      !state.wantsPlay ||
      !state.readyToPlay ||
      !video.paused ||
      state.sourceGap !== undefined ||
      (state.decoderRecovery && state.decoderRecovery.phase !== 'playing')
    )
      return;
    if (state.speed > 1 && !state.streamFinished) {
      // A real gap is not a shortage of bytes. Preserve the explicit gap
      // action even during accelerated playback instead of waiting forever.
      showBufferedGap();
      if (state.sourceGap !== undefined) return;
      const decision = scanBufferDecision(
        video.buffered,
        video.currentTime,
        (state.clip.duration - state.startOffset) / state.mediaSpeed,
        video.playbackRate,
        state.scanRefilling,
        state.absoluteMediaClock,
      );
      if (!decision.ready) {
        if (
          !status.text ||
          status.text === waitingMessage ||
          status.text === scanMessage ||
          status.text === slowScanMessage
        ) {
          status.text = state.scanRefilling ? slowScanMessage : scanMessage;
        }
        return;
      }
    }
    if (status.text === scanMessage || status.text === slowScanMessage) status.text = '';
    const current = state.request;
    const revision = ++state.playAttempt;
    const attempt = state.decoderRecovery?.phase === 'playing' ? state.decoderRecovery : undefined;
    void video.play().catch(error => {
      if (state.request !== current || revision !== state.playAttempt) return;
      playbackDiagnostic('play-rejected', { denied: error.name === 'NotAllowedError' });
      if (error.name === 'NotAllowedError' && state.wantsPlay && state.readyToPlay && !state.held) {
        if (!video.muted) {
          state.autoplayMuted = true;
          syncSound();
          playVideo();
          return;
        }
        state.wantsPlay = false;
        if (attempt === state.decoderRecovery) interruptDecoderRecovery();
        renderIntent();
      }
    });
  }

  return {
    syncSound,
    setSpeed,
    chosenRate,
    setPlaybackRate,
    keepReserve,
    chooseSpeed,
    renderIntent,
    playbackDiagnostic,
    pauseVideo,
    playVideo,
  };
}
