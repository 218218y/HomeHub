// Turns a camera on and off, after a confirmation and a reading of its present state.
import { readJson } from './bounded-json.js';
import { checked, decodePowerState } from './camera-http.js';
import { mountDeviceSettings, mountPowerConfirmation } from './camera-shell.js';
import { reportCatalogIssue } from './live-catalog.js';
import { canUseNativeActions } from './live-choice.js';
import { byId, cameraPower, devices, page } from './live-page.js';
import { fastVideos } from './live-fast-videos.js';
import { reconcile, setWanted } from './live-player.js';
import { archive, closeCardReview } from './live-review.js';
import { updateTile } from './live-tile.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

/**
 * @param {Camera} camera
 * @param {'power' | 'settings'} action
 * @param {AbortSignal} signal
 * @param {object} [change]
 */
async function ask(camera, action, signal, change) {
  const response = await checked(
    fetch(`${mount}/api/devices/${camera.id}/${action}`, {
      signal,
      cache: 'no-store',
      ...(change && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': action },
        body: JSON.stringify(change),
      }),
    }),
  );
  return readJson(response, signal, 64 * 1024);
}

/** @param {Camera} camera @param {AbortSignal} signal @param {{on: boolean, expected: boolean}} [change] */
const askPower = async (camera, signal, change) => decodePowerState(await ask(camera, 'power', signal, change)).on;

export const deviceSettings = mountDeviceSettings(byId('camera-device-controls'), {
  allowed: (/** @type {Camera} */ camera) =>
    Boolean(page.active && devices.get(camera.id) === camera && canUseNativeActions(camera)),
  liveVideo: camera => (camera.live && !camera.archivePaused ? camera.player?.video : undefined),
  adjustable: camera => Boolean(page.canControl && camera.features?.settings),
  hasFastVideos: camera => camera.features?.recordings === true,
  openFastVideos: camera => fastVideos.open(camera, page.canControl),
  settings: async (camera, signal, change) => {
    const send = async () =>
      /** @type {import('./camera-shell.js').DeviceReply | undefined} */ (
        await ask(camera, 'settings', AbortSignal.any([signal, AbortSignal.timeout(34000)]), change)
      );
    const maintenance = change && 'action' in change && (change.action === 'format' || change.action === 'restart');
    return maintenance ? withoutPicture(camera, send) : send();
  },
  hasPower: camera => camera.features?.power === true,
  power: (camera, signal) => askPower(camera, AbortSignal.any([signal, AbortSignal.timeout(28000)])),
  switchPower,
});
export const powerConfirmation = mountPowerConfirmation(byId('camera-power-controls'));

/** All the lenses of one physical camera. @param {Camera} camera */
const lensesOf = camera => {
  const group = camera.features?.group;
  return [...devices.values()].filter(item => item === camera || (group && item.features?.group === group));
};

/** Ends everything this page shows or records from a camera. @param {Camera[]} lenses */
async function release(lenses) {
  for (const item of lenses) {
    archive.closeCamera(item);
    closeCardReview(item);
    await item.recording.stop();
    setWanted(item, false);
  }
  reconcile();
}

/**
 * The card is formatted, and the camera restarted, only while nobody uses the camera. The live pictures return after.
 * @template T
 * @param {Camera} camera
 * @param {() => Promise<T>} work
 */
async function withoutPicture(camera, work) {
  const lenses = lensesOf(camera);
  const playing = lenses.filter(item => item.wanted);
  await release(lenses);
  try {
    return await work();
  } finally {
    for (const item of playing) if (devices.get(item.id) === item) setWanted(item, true);
    reconcile();
  }
}

/** @param {Camera} camera @param {boolean} desired @param {boolean} expected */
async function switchPower(camera, desired, expected) {
  const group = camera.features?.group;
  if (
    !page.canControl ||
    !group ||
    !canUseNativeActions(camera) ||
    !camera.features?.power ||
    cameraPower.get(group)?.busy
  )
    return;
  const paint = () => {
    for (const item of lensesOf(camera)) updateTile(item);
  };
  const state = cameraPower.get(group) ?? {};
  const read = () => askPower(camera, AbortSignal.timeout(22000));
  /** @param {{on: boolean, expected: boolean}} wanted */
  const change = wanted => askPower(camera, AbortSignal.timeout(26000), wanted);
  state.busy = true;
  cameraPower.set(group, state);
  paint();
  let changing = false;
  try {
    state.on = await read();
    // The switch describes an explicitly observed state. A stale switch must
    // not invert a change made on another computer while the dialog was open.
    if (state.on !== expected) {
      reportCatalogIssue('מצב המצלמה השתנה. ההגדרות מתעדכנות.');
      return;
    }
    if (desired === expected) return;
    const { name } = camera;
    const question = desired ? 'להפעיל את ' + name + '?' : 'לכבות את ' + name + '? הכיבוי יפסיק את השידור מהמצלמה.';
    if (
      !page.active ||
      !(await powerConfirmation.ask(question)) ||
      !page.canControl ||
      !page.active ||
      devices.get(camera.id) !== camera ||
      !canUseNativeActions(camera)
    )
      return;
    changing = true;
    if (!desired) await release(lensesOf(camera));
    const wanted = { on: desired, expected };
    try {
      state.on = await change(wanted);
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'cameraInUse') throw error;
      await new Promise(resolve => setTimeout(resolve, 850));
      state.on = await change(wanted);
    }
  } catch (error) {
    if (changing) {
      try {
        state.on = await read();
      } catch {
        state.on = null;
      }
    }
    reportCatalogIssue(/** @type {Error} */ (error).message);
  } finally {
    state.busy = false;
    paint();
    reconcile();
  }
}
