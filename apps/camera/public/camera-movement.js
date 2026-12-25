// Moving a camera by one step. A camera moves for one request at a time.
import { cameraErrors, checked } from './camera-http.js';
import { mount } from './runtime.js';

/**
 * @param {{id: string, owner: string}} camera
 * @param {() => unknown} allowed
 * @param {(state: {busy: boolean, status: string}) => void} update
 */
export function cameraMovement(camera, allowed, update) {
  /** @type {AbortController | undefined} */
  let moving;

  /** @param {string} direction */
  async function move(direction) {
    if (moving || !allowed() || !['up', 'down', 'left', 'right'].includes(direction)) return;
    const request = new AbortController();
    moving = request;
    update({ busy: true, status: 'שולח פקודת תנועה…' });
    let status = '';
    try {
      const query = '?view=' + camera.owner;
      await checked(
        fetch(mount + '/api/devices/' + camera.id + '/step' + query, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'step' },
          body: JSON.stringify({ direction }),
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(13000)]),
        }),
      );
    } catch (error) {
      const { name, message } = /** @type {Error} */ (error);
      if (!request.signal.aborted) status = (name === 'TimeoutError' && cameraErrors.timedOut) || message;
    } finally {
      moving = undefined;
      update({ busy: false, status });
    }
  }
  return { move, cancel: () => moving?.abort() };
}
