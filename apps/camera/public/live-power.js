// Turns a camera on and off, after a confirmation and a reading of its present state.
import { readJson } from './bounded-json.js';
import { cameraDeviceSettings } from './camera-device-settings.js';
import { checked, decodePowerState } from './camera-http.js';
import { reportCatalogIssue } from './live-catalog.js';
import { canUseNativeActions } from './live-choice.js';
import { byId, cameraPower, devices, dialog, page } from './live-page.js';
import { reconcile, setWanted } from './live-player.js';
import { archive, closeCardReview } from './live-review.js';
import { updateTile } from './live-tile.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

export const deviceSettings = cameraDeviceSettings(
  dialog('camera-device-settings'),
  mount,
  (/** @type {Camera} */ camera) =>
    Boolean(
      camera &&
      page.canControl &&
      page.active &&
      devices.get(camera.id) === camera &&
      canUseNativeActions(camera) &&
      camera.features?.power,
    ),
  toggleCameraPower,
);

// Native confirm() is suppressed in a cross-origin sandboxed frame. Use the
// same accessible in-page confirmation locally and through the gateway.
/** @type {Promise<boolean> | undefined} */
let powerConfirmation;
/** @param {string} message */
function confirmCameraPower(message) {
  const confirmation = dialog('camera-power-confirm');
  if (powerConfirmation || confirmation.open || !page.active) return Promise.resolve(false);
  confirmation.returnValue = '';
  byId('camera-power-message').textContent = message;
  confirmation.showModal();
  /** @type {HTMLElement} */ (confirmation.querySelector('[value="cancel"]')).focus();
  powerConfirmation = new Promise(resolve => {
    confirmation.addEventListener(
      'close',
      () => {
        powerConfirmation = undefined;
        resolve(page.active && confirmation.returnValue === 'confirm');
      },
      { once: true },
    );
  });
  return powerConfirmation;
}

/** @param {Camera} camera @param {boolean} desired @param {boolean} expected */
async function toggleCameraPower(camera, desired, expected) {
  const group = camera.features?.group;
  if (
    !page.canControl ||
    !group ||
    !canUseNativeActions(camera) ||
    !camera.features?.power ||
    cameraPower.get(group)?.busy
  )
    return;
  const peers = () => [...devices.values()].filter(item => item.features?.group === group);
  const paint = () => {
    for (const item of peers()) updateTile(item);
  };
  const state = cameraPower.get(group) ?? {};
  const endpoint = mount + '/api/devices/' + camera.id + '/power';
  /** @param {number} timeout @param {RequestInit} [options] */
  const power = async (timeout, options = {}) => {
    const signal = AbortSignal.timeout(timeout);
    const response = await checked(fetch(endpoint, { ...options, signal }));
    return decodePowerState(await readJson(response, signal, 64 * 1024));
  };
  const read = () => power(22000);
  /** @param {boolean} on @param {boolean} expected */
  const ask = (on, expected) =>
    power(26000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'power' },
      body: JSON.stringify({ on, expected }),
    });
  state.busy = true;
  cameraPower.set(group, state);
  paint();
  let changing = false;
  try {
    const observed = await read();
    state.on = observed.on;
    // The switch describes an explicitly observed state. A stale switch must
    // not invert a change made on another computer while the dialog was open.
    if (observed.on !== expected) {
      reportCatalogIssue('מצב המצלמה השתנה. ההגדרות מתעדכנות.');
      return;
    }
    const on = desired;
    if (on === observed.on) return;
    const name = camera.name;
    const prompt = on ? 'להפעיל את ' + name + '?' : 'לכבות את ' + name + '? הכיבוי יפסיק את השידור מהמצלמה.';
    if (
      !(await confirmCameraPower(prompt)) ||
      !page.canControl ||
      !page.active ||
      devices.get(camera.id) !== camera ||
      !canUseNativeActions(camera)
    )
      return;
    changing = true;
    if (!on) {
      if (page.cardReview?.camera.features?.group === group) closeCardReview();
      for (const item of peers()) {
        archive.closeCamera(item);
        await item.recording.stop();
        setWanted(item, false);
      }
      reconcile();
    }
    try {
      state.on = (await ask(on, observed.on)).on;
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'cameraInUse') throw error;
      await new Promise(resolve => setTimeout(resolve, 850));
      state.on = (await ask(on, observed.on)).on;
    }
  } catch (error) {
    if (changing) {
      try {
        state.on = (await read()).on;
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
