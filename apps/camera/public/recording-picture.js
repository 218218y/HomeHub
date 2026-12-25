// The picture on the screen: the last one while a new read opens, the first one of a read, and a read that brings none.

const heldFrameWidth = 1920;

/** @param {import('./recording-parts.js').Player} player */
export function playerPicture(player) {
  const {
    state,
    video,
    status,
    prompt,
    placeholder,
    firstFrameDeadlineMs,
    lifetime,
    onFrame,
    onReady,
    onFailure,
    onReadStalled,
  } = player;

  // While a new read opens at the same moment, the last picture stays on the screen.
  function holdFrame() {
    if (video.hidden || !video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const frame = document.createElement('canvas');
    frame.width = Math.min(heldFrameWidth, video.videoWidth);
    frame.height = Math.round((frame.width * video.videoHeight) / video.videoWidth);
    frame.className = 'archive-held-frame';
    frame.setAttribute('data-video-zoom-picture', '');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.transform = video.style.transform;
    try {
      frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height);
    } catch {
      return;
    }
    state.heldFrame?.remove();
    state.heldFrame = frame;
    video.after(frame);
  }

  function releaseHeldFrame() {
    const frame = state.heldFrame;
    if (!frame) return;
    state.heldFrame = undefined;
    const remove = () => frame.remove();
    if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(remove);
    setTimeout(remove, typeof video.requestVideoFrameCallback === 'function' ? 400 : 0);
  }

  function showFrame() {
    if (!state.readyToPlay || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (video.hidden) {
      video.hidden = false;
      placeholder.hidden = true;
      releaseHeldFrame();
      const current = state.request;
      onFrame();
      if (state.request !== current || lifetime.signal.aborted) return;
    }
    if (!state.reportedReady) {
      clearTimeout(state.firstFrameTimer);
      state.reportedReady = true;
      onReady?.();
    }
  }

  /** @param {AbortController} controller @param {number} at */
  function waitForFirstFrame(controller, at, extending = false) {
    clearTimeout(state.firstFrameTimer);
    if (!extending) {
      state.firstFrameTarget = at;
      state.firstFrameProgress = 0;
      state.firstFrameHardDeadline =
        performance.now() + firstFrameDeadlineMs + Math.min(90000, Math.max(0, at - (state.clip?.start ?? at)) * 1000);
    }
    state.firstFrameTimer = setTimeout(
      () => {
        if (controller !== state.request || controller.signal.aborted || state.reportedReady) return;
        if (document.hidden) waitForFirstFrame(controller, at);
        else recoverRead(controller, at, 'first-frame-timeout');
      },
      Math.min(firstFrameDeadlineMs, Math.max(0, state.firstFrameHardDeadline - performance.now())),
    );
  }

  /** @param {AbortController | undefined} controller @param {number} at @param {string} reason */
  function recoverRead(controller, at, reason) {
    if (!controller || controller !== state.request || controller.signal.aborted) return;
    player.playbackDiagnostic(reason);
    state.retryAt = at;
    controller.abort();
    state.readyToPlay = false;
    player.pauseVideo();
    if (onReadStalled(at, { timedOut: true })) return;
    state.wantsPlay = false;
    player.renderIntent();
    status.textContent = 'ההקלטה לא התקדמה. לחצו על נגן כדי לנסות שוב מאותה נקודה.';
    prompt.textContent = status.textContent;
    onFailure(status.textContent);
  }

  return { holdFrame, releaseHeldFrame, showFrame, waitForFirstFrame, recoverRead };
}
