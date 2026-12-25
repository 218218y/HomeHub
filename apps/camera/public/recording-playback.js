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
  const { state, video, status, speed, sound, volume, playPause, recoveryButton, capture, iconAsset, onSeek } = player;
  const { showBufferedGap, interruptDecoderRecovery } = player.recovery;

  function syncSound() {
    sound.disabled = Number(speed.value) > 1;
    video.muted = sound.disabled || !state.soundOn || state.autoplayMuted;
    volume.hidden = video.muted;
    sound.setAttribute('aria-pressed', String(!video.muted));
    sound.title = sound.disabled
      ? 'צפייה מהירה ללא שמע'
      : state.autoplayMuted
        ? 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה'
        : '';
    sound.setAttribute('aria-label', sound.title || (video.muted ? 'הפעל שמע' : 'השתק'));
    sound.querySelector('use')?.setAttribute('href', iconAsset + '#' + (video.muted ? 'mute' : 'volume'));
  }

  function setPlaybackRate() {
    state.buildingReserve = false;
    try {
      video.playbackRate = Number(speed.value) / state.mediaSpeed;
      video.defaultPlaybackRate = video.playbackRate;
    } catch {
      status.textContent = 'הדפדפן אינו תומך במהירות שנבחרה.';
    }
  }

  // Only for ordinary single-camera viewing: a shared clock, a scan of full media
  // or a stream that has already arrived keeps its exact rate.
  function keepReserve() {
    const last = video.buffered.length - 1;
    if (state.mediaSpeed > 1) {
      const steady =
        state.streamFinished || state.held || state.sharedRate || !state.readyToPlay || last < 0 || video.paused;
      const rate =
        (Number(speed.value) / state.mediaSpeed) *
        (steady ? 1 : scanPace(video.buffered.end(last) - video.currentTime));
      if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
      return;
    }
    const applies =
      state.continuous &&
      !state.streamFinished &&
      !state.held &&
      !state.sharedRate &&
      state.mediaSpeed === 1 &&
      Number(speed.value) === 1 &&
      state.readyToPlay &&
      !state.decoderRecovery &&
      last >= 0 &&
      video.currentTime >= video.buffered.start(last);
    const ahead = applies ? video.buffered.end(last) - video.currentTime : Infinity;
    const building = ahead < (state.buildingReserve ? reserveFull : reserveLow);
    if (building === state.buildingReserve) return;
    state.buildingReserve = building;
    video.playbackRate = building ? reserveRate : Number(speed.value) / state.mediaSpeed;
  }

  function changeSpeed() {
    capture.retire();
    capture.render();
    interruptDecoderRecovery();
    const rate = Number(speed.value);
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
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
    if (state.clip && state.request && !state.request.signal.aborted && needsNewMedia) {
      const instant = state.clip.start + player.currentOffset();
      player.prepareSeek(true);
      onSeek(instant, { sameMoment: true });
      return;
    }
    setPlaybackRate();
    playVideo();
  }

  function renderIntent() {
    const action = state.decoderRecovery?.phase
      ? undefined
      : (state.decoderRecovery?.action ?? (state.sourceGap !== undefined ? 'המשך אחרי הפער' : undefined));
    recoveryButton.hidden = action === undefined;
    recoveryButton.textContent = action ?? '';
    const playing = state.sharedPlaying ?? state.wantsPlay;
    const label = (playing ? 'השהה' : 'נגן') + (state.sharedPlaying === undefined ? '' : ' הכול');
    if (playPause.getAttribute('aria-label') === label) return;
    playPause.setAttribute('aria-label', label);
    playPause.querySelector('use')?.setAttribute('href', iconAsset + '#' + (playing ? 'pause' : 'play'));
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
    if (Number(speed.value) > 1 && !state.streamFinished) {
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
          !status.textContent ||
          status.textContent === waitingMessage ||
          status.textContent === scanMessage ||
          status.textContent === slowScanMessage
        ) {
          status.textContent = state.scanRefilling ? slowScanMessage : scanMessage;
        }
        return;
      }
    }
    if (status.textContent === scanMessage || status.textContent === slowScanMessage) status.textContent = '';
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
    setPlaybackRate,
    keepReserve,
    changeSpeed,
    renderIntent,
    playbackDiagnostic,
    pauseVideo,
    playVideo,
  };
}
