// The saved angles of a motor camera on its card: the list, the way to one of them, and the picture that shows it. The
// camera page and the home page share it.
import { readJson } from './bounded-json.js';
import { cameraErrors, checked } from './camera-http.js';

/**
 * @typedef {{id: string, owner: string, player?: {video: HTMLVideoElement} | null | undefined}} Camera
 * `owner` is the connection of the open picture, which also moves the camera.
 * @typedef {import('./camera-shell.js').SavedAngle} SavedAngle
 * @typedef {import('./camera-shell.js').Angle} Angle
 * @typedef {import('./camera-shell.js').AnglesView} AnglesView
 */

/** @type {AnglesView} */
export const noAngles = { list: undefined, here: undefined, going: undefined, busy: false, status: '' };
const pictureWidth = 360;
/** The picture on the page is a moment behind the camera. */
const settleMs = 900;

/** What the camera shows now, small enough to keep. @param {HTMLVideoElement | undefined} video */
function takePicture(video) {
  if (!video?.videoWidth || !video.videoHeight) return;
  const canvas = document.createElement('canvas');
  canvas.width = pictureWidth;
  canvas.height = Math.round((pictureWidth * video.videoHeight) / video.videoWidth);
  canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.75).split(',')[1];
}

/**
 * @param {Camera} camera
 * @param {() => unknown} allowed
 * @param {(state: AnglesView) => void} update
 * @param {{mount: string, request?: typeof fetch}} service
 */
export function cameraAngles(camera, allowed, update, { mount, request = fetch }) {
  let lifetime = new AbortController();
  let state = noAngles;
  /** Only the newest movement may say where the camera looks. */
  let movement = 0;

  /** @param {Partial<AnglesView>} patch */
  function show(patch) {
    state = { ...state, ...patch };
    update(state);
  }

  /** @param {string} path @param {string} action @param {number} timeout @param {object} [body] */
  async function ask(path, action, timeout, body) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
    const response = await checked(
      request(`${mount}/api/devices/${camera.id}/${path}`, {
        signal,
        cache: 'no-store',
        ...(body && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Camera-Action': action },
          body: JSON.stringify(body),
        }),
      }),
    );
    return readJson(response, signal, 64 * 1024);
  }

  /** @param {object} [change] */
  async function list(change) {
    const reply = /** @type {{angles: SavedAngle[]}} */ (await ask('angles', 'angles', 25000, change));
    show({ list: reply.angles });
  }

  /** Moves to an angle, or only asks where the camera looks. @param {Angle} [target] */
  const turn = async target =>
    /** @type {Angle} */ (
      await ask('angle?view=' + camera.owner, 'angle', 16000, target ? { target } : /** @type {object} */ ({}))
    );

  /** @param {unknown} error @param {AbortSignal} signal */
  function report(error, signal) {
    if (signal.aborted) return;
    const { name, message } = /** @type {Error} */ (error);
    show({ status: (name === 'TimeoutError' && cameraErrors.timedOut) || message });
  }

  /** An angle that has no picture gets one when the camera stands there. @param {string} id @param {number} arrived */
  async function picture(id, arrived) {
    const { signal } = lifetime;
    await new Promise(resolve => setTimeout(resolve, settleMs));
    if (signal.aborted || arrived !== movement || state.busy || !allowed()) return;
    const taken = takePicture(camera.player?.video);
    // Nobody waits for it. It is taken again the next time.
    if (taken) await list({ action: 'picture', id, picture: taken }).catch(() => {});
  }

  /** One change of the list at a time. @param {() => Promise<unknown>} work */
  async function change(work) {
    if (state.busy || !allowed()) return false;
    const { signal } = lifetime;
    show({ busy: true, status: '' });
    try {
      await work();
      return !signal.aborted;
    } catch (error) {
      report(error, signal);
      // The list of the camera was changed elsewhere, or the answer to the change was lost.
      if (!signal.aborted) await list().catch(() => {});
      return false;
    } finally {
      if (!signal.aborted) show({ busy: false });
    }
  }

  return {
    async open() {
      if (!allowed()) return;
      const { signal } = lifetime;
      const asked = movement;
      show({ status: '' });
      await Promise.all([
        list().catch(error => report(error, signal)),
        // Without it the list is only not marked.
        turn()
          .then(here => asked === movement && !signal.aborted && show({ here }))
          .catch(() => {}),
      ]);
    },
    /** @param {SavedAngle} angle */
    async go({ id, angle, elevation, picture: saved }) {
      if (!allowed()) return;
      const { signal } = lifetime;
      const own = ++movement;
      show({ going: id, here: undefined, status: '' });
      try {
        const here = await turn({ angle, elevation });
        if (own !== movement || signal.aborted) return;
        show({ here, going: undefined });
        if (!saved) void picture(id, own);
      } catch (error) {
        if (own !== movement || signal.aborted) return;
        show({ going: undefined });
        report(error, signal);
      }
    },
    /** @param {string} name */
    add: name =>
      change(async () => {
        const here = await turn();
        await list({ action: 'add', name, ...here, picture: takePicture(camera.player?.video) });
        show({ here });
      }),
    /** @param {string} id @param {string} name */
    rename: (id, name) => change(() => list({ action: 'rename', id, name })),
    /** @param {string} id */
    remove: id => change(() => list({ action: 'remove', id })),
    /** @param {string} id */
    retake: id => change(() => list({ action: 'picture', id, picture: takePicture(camera.player?.video) })),
    /** @param {SavedAngle} angle */
    picture: ({ id, picture: taken }) => `${mount}/api/devices/${camera.id}/angles/${id}?${taken}`,
    /** The picture ended, and with it the way to the motor. */
    cancel() {
      movement++;
      lifetime.abort();
      lifetime = new AbortController();
      show({ here: undefined, going: undefined, busy: false, status: '' });
    },
  };
}
