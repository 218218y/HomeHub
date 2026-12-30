// Moving a camera from its card on the live page.
import { cameraErrors, checked } from './camera-http.js';
import { cameraSteps } from './camera-steps.js';
import { mount } from './runtime.js';

/** @typedef {'up' | 'down' | 'left' | 'right'} Direction */

/**
 * @param {{id: string, owner: string}} camera
 * @param {() => unknown} allowed
 * @param {(state: {busy: boolean, status: string}) => void} update
 */
export function cameraMovement(camera, allowed, update) {
  let lifetime = new AbortController();
  let status = '';

  /** @param {Direction} direction */
  async function send(direction) {
    if (!allowed()) return false;
    const { signal } = lifetime;
    try {
      await checked(
        fetch(mount + '/api/devices/' + camera.id + '/step?view=' + camera.owner, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'step' },
          body: JSON.stringify({ direction }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(13000)]),
        }),
      );
      return !signal.aborted;
    } catch (error) {
      const { name, message } = /** @type {Error} */ (error);
      if (!signal.aborted) status = (name === 'TimeoutError' && cameraErrors.timedOut) || message;
      return false;
    }
  }
  /** @type {ReturnType<typeof cameraSteps<Direction>>} */
  const steps = cameraSteps(send, busy => {
    if (busy) status = '';
    update({ busy, status });
  });
  return {
    press: steps.press,
    release: steps.release,
    cancel() {
      steps.stop();
      lifetime.abort();
      lifetime = new AbortController();
    },
  };
}
