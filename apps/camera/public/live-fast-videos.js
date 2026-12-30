// Joins the dialog of the fast videos to the computer that makes them.
import { readJson } from './bounded-json.js';
import { checked } from './camera-http.js';
import { mountFastVideos } from './camera-shell.js';
import { byId } from './live-page.js';
import { mount } from './runtime.js';

/** @param {{id: string}} camera */
const path = camera => `${mount}/api/devices/${camera.id}/fast-videos`;

export const fastVideos = mountFastVideos(byId('camera-fast-videos'), {
  /** @param {import('./live-page.js').Camera} camera */
  async exchange(camera, signal, change) {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
    const response = await checked(
      fetch(path(camera), {
        signal: limited,
        cache: 'no-store',
        ...(change && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'fast-videos' },
          body: JSON.stringify(change),
        }),
      }),
    );
    return /** @type {import('./camera-shell.js').FastVideoReport} */ (await readJson(response, limited, 256 * 1024));
  },
  address: (camera, id) => path(camera) + '/' + id,
});
