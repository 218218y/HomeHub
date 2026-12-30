// Rooms, the order of the cameras, and what is remembered of them in this browser.
import { orderCameraInventory } from './camera-inventory.js';
import { bindCameraLayout } from './camera-layout.js';
import { bindCameraReorder } from './camera-reorder.js';
import { persistCameraChanges, reorderedCameras } from './layout-preference.js';
import { alternateLens, matchesRoom } from './live-choice.js';
import { announce, camerasOf, devices, grid, page, pageView, preferences, shortcut } from './live-page.js';
import { closeTileActions } from './live-tile.js';

/** @param {...keyof import('./layout-preference.js').Preferences} fields */
export function savePreferences(...fields) {
  if (shortcut) return;
  try {
    if (!fields.length) fields.push('selected');
    if (fields.includes('selected') && preferences.resumeSelection && devices.size) {
      for (const camera of devices.values()) {
        if (camera.catalogPending) continue;
        if (camera.wanted && !camera.focusAutoplay && !alternateLens(camera)) preferences.selected.add(camera.layoutId);
        else preferences.selected.delete(camera.layoutId);
      }
    }
    const room = fields.length === 1 && fields[0] === 'roomOrders' ? page.roomFilter : undefined;
    persistCameraChanges(localStorage, preferences, fields, room);
    return true;
  } catch {
    pageView.update({ issue: 'העדפות המצלמות לא נשמרו. בדקו את הרשאות האחסון והמקום הפנוי בדפדפן.' });
    return false;
  }
}

export const cameraLayout = bindCameraLayout(grid, () => {
  const byLayout = new Map([...devices.values()].map(camera => [camera.layoutId, camera.card]));
  const priority = [...new Set([...savedRoomOrder(), ...preferences.large])];
  return priority.flatMap(id => byLayout.get(id) ?? []);
});
export const reorder = bindCameraReorder(grid, {
  enabled: () =>
    page.active &&
    !page.focusId &&
    !page.fullscreenId &&
    roomOrder().length > 1 &&
    (window.visualViewport?.scale ?? 1) <= 1.001,
  commit: commitOrder,
});
const savedRoomOrder = () =>
  (page.roomFilter &&
    Object.hasOwn(preferences.roomOrders, page.roomFilter) &&
    preferences.roomOrders[page.roomFilter]) ||
  [];
export function roomOrder() {
  if (!page.roomFilter) return page.order;
  const cameras = camerasOf(page.order).filter(matchesRoom);
  return orderCameraInventory(
    cameras,
    savedRoomOrder(),
    cameras.map(camera => camera.id),
  );
}

function renderRoomNavigation() {
  const rooms = [
    ...new Set(
      camerasOf(page.order)
        .map(camera => camera.room)
        .filter(Boolean),
    ),
  ].sort((a, b) => a.localeCompare(b, 'he'));
  if (!rooms.includes(page.roomFilter)) page.roomFilter = '';
  pageView.update({ rooms: shortcut || !page.order.length ? undefined : rooms, room: page.roomFilter });
}

export function renderOrder() {
  reorder.cancel();
  renderRoomNavigation();
  paintOrder();
}

export function paintOrder() {
  const ids = page.focusId ? [page.focusId] : roomOrder();
  const positions = new Map(ids.map((id, index) => [id, index]));
  for (const camera of devices.values()) {
    const index = positions.get(camera.id);
    const pending = Boolean(camera.catalogPending);
    camera.tile.update({
      hidden: index === undefined,
      previousDisabled: pending || !index,
      nextDisabled: pending || index === undefined || index === ids.length - 1,
    });
  }
  if (page.tileActionsCamera?.card.hidden) closeTileActions();
  /** @param {Element | null} card */
  const cardAfter = card => /** @type {HTMLElement | null} */ (card);
  let reference = cardAfter(grid.firstElementChild);
  for (const id of ids) {
    const card = devices.get(id)?.card;
    if (!card) continue;
    while (reference?.hidden) reference = cardAfter(reference.nextElementSibling);
    if (card === reference) reference = cardAfter(card.nextElementSibling);
    else if (card.parentElement === grid && typeof grid.moveBefore === 'function') grid.moveBefore(card, reference);
    else grid.insertBefore(card, reference);
  }
  cameraLayout.update();
}

/** @param {string} id @param {number} offset */
export function moveCamera(id, offset) {
  const ids = roomOrder();
  const index = ids.indexOf(id);
  const destination = index + offset;
  if (index < 0 || destination < 0 || destination >= ids.length) return;
  const next = ids.filter(other => other !== id);
  next.splice(destination, 0, id);
  commitOrder(next, id);
}

/** @param {string[]} ids @param {string} id */
function commitOrder(ids, id) {
  const activeControl = document.activeElement;
  const keys = camerasOf(ids).map(camera => camera.layoutId);
  const moved = devices.get(id);
  if (page.roomFilter) {
    preferences.roomOrders = {
      ...preferences.roomOrders,
      [page.roomFilter]: reorderedCameras(savedRoomOrder(), keys),
    };
  } else {
    page.order = ids;
    preferences.order = reorderedCameras(preferences.order, keys);
    const large = preferences.large;
    preferences.large = new Set([...keys.filter(key => large.has(key)), ...large]);
  }
  if (page.roomFilter) savePreferences('roomOrders');
  else savePreferences('order', 'large');
  renderOrder();
  if (!moved) return;
  if (activeControl instanceof HTMLButtonElement && activeControl.disabled) {
    const previous = moved.tile.button('previous');
    (activeControl === previous ? moved.tile.button('next') : previous).focus();
  }
  announce(moved.name + ' · מיקום ' + (ids.indexOf(id) + 1));
}
