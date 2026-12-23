import { observeLiveFrames } from './mse-player.js';

/**
 * Owns one browser player, its callbacks and its playback deadline. Admission,
 * device identity, recovery policy and ancillary commands belong to the caller.
 * @template {{video: HTMLVideoElement, ondisconnect: () => void, remove?: () => void}} Player
 * @param {{
 *   open: (visible: () => boolean, fail: (reason?: string) => void) => Player,
 *   visible: () => boolean, frameVisible?: () => boolean,
 *   playing: () => void, stalled: (lastFrame: number) => void, failed: (reason?: string) => void,
 *   resized?: (video: HTMLVideoElement) => void, autoMuted?: () => void, blocked?: () => void
 * }} options
 */
export function startLiveSession({
  open,
  visible,
  frameVisible = visible,
  playing,
  stalled,
  failed,
  resized,
  autoMuted,
  blocked,
}) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let ready = false;
  let failedOnce = false;
  const current = () => !signal.aborted && !failedOnce;
  const canDisplay = () => current() && visible();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  function cancelDeadline() {
    clearTimeout(timer);
    timer = undefined;
  }

  /** @param {string} [reason] */
  function fail(reason) {
    if (signal.aborted || failedOnce) return;
    failedOnce = true;
    cancelDeadline();
    // A transport can fail inside open(). Let the owner publish the session
    // before it receives a callback that may close or replace it.
    if (ready) failed(reason);
    else
      queueMicrotask(() => {
        if (!signal.aborted) failed(reason);
      });
  }
  let player;
  try {
    player = open(canDisplay, fail);
  } catch (error) {
    lifetime.abort();
    throw error;
  }
  const { video } = player;
  const frames = observeLiveFrames(video, () => current() && frameVisible(), playing, stalled);
  video.addEventListener(
    'resize',
    () => {
      if (current()) resized?.(video);
    },
    { signal },
  );
  video.addEventListener(
    'homehub-auto-muted',
    () => {
      if (current()) autoMuted?.();
    },
    { signal },
  );
  video.addEventListener(
    'homehub-play-blocked',
    () => {
      if (current()) blocked?.();
    },
    { signal },
  );
  video.addEventListener(
    'error',
    () => {
      const code = video.error?.code;
      fail(
        code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
          ? 'format'
          : code === MediaError.MEDIA_ERR_DECODE
            ? 'decodeError'
            : undefined,
      );
    },
    { signal },
  );
  ready = true;

  return {
    player,
    signal,
    verifyFrame: frames.verify,
    /** @param {number} [timeout] @param {string} [reason] */
    setDeadline(timeout, reason) {
      if (timeout === undefined) cancelDeadline();
      else if (timer === undefined && current())
        timer = setTimeout(() => {
          timer = undefined;
          if (canDisplay() && frameVisible()) fail(reason);
        }, timeout);
    },
    dispose() {
      if (signal.aborted) return;
      lifetime.abort();
      cancelDeadline();
      frames.stop();
      try {
        player.ondisconnect();
      } finally {
        player.remove?.();
      }
    },
  };
}
