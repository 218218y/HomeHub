// The moment on the screen, and moving to another one within what has arrived.

const keyframeLeadSeconds = 4.5; // The longest measured keyframe group, with its seek margin.
const sparseLeadSeconds = 17.5; // At 16× some cameras send one keyframe of every four.

/** @param {import('./recording-parts.js').Player} player */
export function playerSeek(player) {
  const { state, video, show, status, capture, onPosition, onFailure } = player;
  const { invalidatePresentedFrame } = player.recovery;

  function currentOffset() {
    if (state.pendingSeek !== undefined) return state.pendingSeek;
    if (state.decoderRecovery) return state.decoderRecovery.from * state.mediaSpeed + state.startOffset;
    if (state.absoluteMediaClock && state.clip && state.lastPresented !== undefined)
      return state.lastPresented - state.clip.start;
    return video.currentTime * state.mediaSpeed + state.startOffset;
  }

  // Where viewing stopped: the last picture on the screen, not the clock beyond it.
  function stoppedAt() {
    return state.clip && (state.lastPresented ?? state.clip.start + currentOffset());
  }

  function update() {
    if (!state.clip) return;
    if (state.readyToPlay && state.pendingSeek === undefined)
      onPosition(state.clip.start + Math.min(currentOffset(), state.clip.duration));
  }

  function applySeek() {
    if (state.pendingSeek === undefined || !state.clip || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const wanted = Math.max(0, (state.pendingSeek - state.startOffset) / state.mediaSpeed);
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      const lead =
        state.streamFinished || state.pendingSeek > state.clip.duration - 0.5 ? 0.025 : 0.3 / state.mediaSpeed;
      if (wanted < start - 0.3 || wanted > end - lead) continue;
      state.pendingSeek = undefined;
      state.readyToPlay = true;
      const target = Math.max(start, wanted);
      if (Math.abs(video.currentTime - target) > 0.015) video.currentTime = target;
      status.text = '';
      player.showFrame();
      player.playVideo();
      return;
    }
    // The camera starts at the keyframe before the chosen second and then sends
    // at the natural rate. Waiting for the exact second would show nothing for
    // up to a whole keyframe group, so a time picked on the ruler starts there.
    if (state.startNearby && !state.held && !state.streamFinished && video.buffered.length === 1) {
      const start = video.buffered.start(0);
      const early = (wanted - start) * state.mediaSpeed;
      const lead = state.mediaSpeed === 16 ? sparseLeadSeconds : keyframeLeadSeconds;
      if (early > 0 && early <= lead && video.buffered.end(0) - start >= 0.3 / state.mediaSpeed) {
        state.startNearby = false;
        state.pendingSeek = state.startOffset + start * state.mediaSpeed;
        applySeek();
        return;
      }
    }
    // When native seeking falls back to an earlier timestamp, the camera
    // may deliver the verified prefix at its natural recording rate. Keep
    // waiting only while that prefix demonstrably grows towards the target.
    const bufferedEnd = video.buffered.length ? video.buffered.end(video.buffered.length - 1) * state.mediaSpeed : 0;
    if (
      state.request &&
      !state.streamFinished &&
      bufferedEnd > state.firstFrameProgress + 0.5 &&
      bufferedEnd < state.pendingSeek - state.startOffset &&
      performance.now() < state.firstFrameHardDeadline
    ) {
      state.firstFrameProgress = bufferedEnd;
      player.waitForFirstFrame(state.request, state.firstFrameTarget, true);
      const remaining = Math.ceil(state.pendingSeek - state.startOffset - bufferedEnd);
      if (remaining > 2) {
        status.text = `טוען עד נקודת הזמן שנבחרה · נותרו ${remaining} שניות הקלטה`;
        show({ prompt: status.text });
      }
    }
  }

  function rejectUncoveredSeek() {
    // MSE can finish an append before the video element has processed metadata.
    if (
      !state.streamFinished ||
      !state.clip ||
      state.pendingSeek === undefined ||
      video.readyState < HTMLMediaElement.HAVE_METADATA ||
      state.request?.signal.aborted ||
      state.rejectedSeek
    )
      return;
    state.rejectedSeek = true;
    clearTimeout(state.firstFrameTimer);
    state.retryAt = state.clip.start + state.pendingSeek;
    state.wantsPlay = false;
    player.renderIntent();
    status.text = 'נקודת הזמן שבחרת נמצאת מעבר לחלק שהתקבל.';
    onFailure(status.text);
  }

  /** @param {number} instant */
  function seekBuffered(instant) {
    if (
      !state.clip ||
      !state.request ||
      state.request.signal.aborted ||
      instant < state.clip.start ||
      instant >= state.clip.start + state.clip.duration
    )
      return false;
    const offset = Math.min(instant - state.clip.start, state.clip.duration - 0.12);
    const target = (offset - state.startOffset) / state.mediaSpeed;
    const buffered = video.buffered;
    const end = buffered.length ? buffered.end(buffered.length - 1) : 0;
    const covered = Array.from({ length: buffered.length }, (_, i) => i).some(
      i => target >= buffered.start(i) - 0.015 && target <= buffered.end(i) - 0.025,
    );
    if (!covered && (state.streamFinished || !buffered.length || target < end || target > end + 2 / state.mediaSpeed))
      return false;
    capture.interrupt();
    clearTimeout(state.waitingTimer);
    clearTimeout(state.decoderRecovery?.timer);
    state.sourceGap = state.decoderRecovery = undefined;
    state.lastAutomaticRecovery = undefined;
    player.renderIntent();
    state.pendingSeek = offset;
    state.startNearby = false;
    state.rejectedSeek = state.scanRefilling = false;
    state.readyToPlay = false;
    state.reportedReady = false;
    player.waitForFirstFrame(state.request, state.clip.start + offset);
    invalidatePresentedFrame();
    if (!covered) player.pauseVideo();
    status.text = 'טוען את נקודת הזמן…';
    applySeek();
    update();
    return true;
  }

  /** Joins a clock that is ahead by more than a second and a half of viewing. @param {number} at */
  function catchUp(at) {
    if (
      state.held ||
      // The jump would cut what is being recorded.
      capture.recording ||
      !state.wantsPlay ||
      !state.readyToPlay ||
      !state.clip ||
      video.seeking ||
      video.ended ||
      state.sourceGap ||
      state.decoderRecovery ||
      at - (state.clip.start + currentOffset()) < 1.5 * Math.max(1, state.speed)
    )
      return;
    const target = (at - state.clip.start - state.startOffset) / state.mediaSpeed;
    for (let i = 0; i < video.buffered.length; i++) {
      if (target < video.buffered.start(i) || target + 0.35 > video.buffered.end(i)) continue;
      // Only correct within verified, already buffered media. Never jump a source gap.
      if (video.currentTime < video.buffered.start(i) - 0.015) return;
      invalidatePresentedFrame();
      video.currentTime = target;
      return;
    }
  }

  return { currentOffset, stoppedAt, update, applySeek, rejectUncoveredSeek, seekBuffered, catchUp };
}
