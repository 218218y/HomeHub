// One camera alone on the page, with control of its movement.
import { readJson } from './bounded-json.js';
import { checked, decodeControlTicket } from './camera-http.js';
import { canUseNativeActions, handoffRequired } from './live-choice.js';
import { paintOrder, reorder } from './live-order.js';
import { byId, devices, grid, liveTab, page } from './live-page.js';
import { setWanted, syncPresentation } from './live-player.js';
import { syncCardReviewFullscreen } from './live-review.js';
import { closeTileActions, updateSizeAvailability, updateTile } from './live-tile.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

/** @param {Camera} camera @param {AbortSignal} signal @param {string} [release] */
export async function controlTicket(camera, signal, release) {
  const response = await checked(
    fetch(mount + '/api/devices/' + camera.id + '/control', {
      method: 'POST',
      headers: { 'X-Camera-Action': 'control', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tab: liveTab, owner: camera.owner, ...(release && { release }) }),
      signal,
      keepalive: Boolean(release),
    }),
  );
  // A release only needs to have been accepted; there is no new ticket to use.
  if (release) return void (await response.body?.cancel());
  return decodeControlTicket(await readJson(response, signal, 64 * 1024));
}

/** @param {Camera | undefined} camera */
export async function releaseControl(camera, ticket = camera?.controlTicket, confirm = false) {
  if (!camera || !ticket) return;
  try {
    await controlTicket(camera, AbortSignal.timeout(2500), ticket);
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  } catch (error) {
    if (confirm) throw error;
    if (camera.controlTicket === ticket) camera.controlTicket = undefined;
  }
}

/** @param {string | undefined} id */
export async function requestFocus(id) {
  page.focusRequest?.abort();
  const camera = devices.get(id);
  if (camera?.catalogPending) return;
  if (!camera || !handoffRequired(camera) || (camera.native && camera.live)) {
    setFocus(id);
    return;
  }
  const controller = new AbortController();
  page.focusRequest = controller;
  try {
    const ticket = await controlTicket(camera, AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]));
    if (controller.signal.aborted || !page.active || devices.get(id) !== camera || !canUseNativeActions(camera)) {
      void releaseControl(camera, ticket);
      return;
    }
    camera.controlTicket = ticket;
    setFocus(id);
  } catch {
    if (!controller.signal.aborted) {
      camera.error = 'המצלמה בשימוש או שלא התקבלה הרשאה לשליטה. אפשר לנסות שוב לאחר השחרור.';
      updateTile(camera);
    }
  } finally {
    if (page.focusRequest === controller) page.focusRequest = undefined;
  }
}

/** @param {string | undefined} id */
export function setFocus(id) {
  const target = devices.get(id);
  if (target?.catalogPending) return;
  reorder.cancel();
  const previous = page.focusId;
  const leaving = devices.get(previous);
  if (previous !== id) {
    closeTileActions();
    void releaseControl(leaving);
    leaving?.controlOpening?.abort();
  }
  if (previous !== id && leaving?.focusAutoplay) {
    leaving.focusAutoplay = false;
    setWanted(leaving, false);
  }
  page.focusId = id;
  if (leaving) updateSizeAvailability(leaving);
  if (target) {
    updateSizeAvailability(target);
    if (!target.wanted) target.focusAutoplay = true;
    setWanted(target, true, previous !== id && Boolean(target.nativeFailed || target.recoveryBlocked));
  }
  byId('focus-bar').hidden = !id;
  byId('reorder-hint').hidden = !page.editing || !!id;
  grid.classList.toggle('is-focused', !!id);
  paintOrder();
  syncCardReviewFullscreen();
  syncPresentation();
  if (id) {
    byId('leave-focus').focus({ preventScroll: true });
    grid.scrollIntoView({ block: 'nearest' });
  } else if (leaving) {
    const { focus, fullscreen } = leaving.buttons;
    (focus.hidden ? fullscreen : focus).focus({ preventScroll: true });
  }
}

/** @param {Camera} camera */
export function toggleFullscreen(camera) {
  reorder.cancel();
  if (camera.catalogPending && !camera.player && !camera.fullscreen.active) return;
  void camera.fullscreen.toggle();
}
