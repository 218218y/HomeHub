// The name and the room of each camera, shared by all the computers.
import { readJson } from './bounded-json.js';
import { checked, decodePresentation } from './camera-http.js';
import { mountCameraEditor } from './camera-shell.js';
import { reportCatalogIssue } from './live-catalog.js';
import { renderOrder } from './live-order.js';
import { byId, devices, page, pageView } from './live-page.js';
import { syncPresentation } from './live-player.js';
import { updateTile } from './live-tile.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 */

export const presentationConflict =
  'שם המצלמה או החדר שונו במחשב אחר. ההגדרה המסונכרנת מוצגת כעת. לפתיחת עריכה מחדש, לחצו על שם המצלמה.';

export const editor = page.canControl ? mountCameraEditor(byId('camera-edit-controls'), savePresentation) : undefined;

/** @param {Camera} camera @param {{alias?: string | undefined, room?: string | undefined}} presentation */
export function setPresentation(camera, { alias = '', room = '' }) {
  camera.alias = alias;
  camera.room = room;
  camera.name = alias || camera.sourceName;
}

/** @param {Camera} camera */
export function editPresentation(camera) {
  if (!editor || camera.catalogPending) return;
  const rooms = [...new Set([...devices.values()].map(item => item.room).filter(Boolean))];
  editor.open({ id: camera.id, alias: camera.alias, name: camera.sourceName, room: camera.room, rooms });
}

/** @param {string} id @param {{alias: string, room: string}} fields */
async function savePresentation(id, fields) {
  const camera = devices.get(id);
  if (!camera || camera.catalogPending) return 'לא ניתן לשמור עד לאימות המצלמה.';
  try {
    const signal = AbortSignal.timeout(5000);
    const response = await checked(
      fetch(mount + '/api/cameras/' + id + '/presentation', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'presentation' },
        body: JSON.stringify(fields),
        signal,
      }),
    );
    const presentation = decodePresentation(await readJson(response, signal, 64 * 1024));
    page.presentationRevision++;
    if (devices.get(id) === camera) {
      setPresentation(camera, presentation);
      updateTile(camera);
      renderOrder();
      updateShortcutChoices();
    }
  } catch (error) {
    const { code } = /** @type {{code?: string}} */ (error);
    if (code === 'presentationConflict') return presentationConflict;
    return code === 'presentationInvalid' ? 'הגדרות המצלמה פגומות. הקובץ המקורי נשמר.' : 'השמירה נכשלה. נסו שוב.';
  }
}

export async function refreshPresentation() {
  if (!page.active || document.hidden || !devices.size || page.refreshing) return;
  const before = page.presentationRevision;
  try {
    const signal = AbortSignal.timeout(3500);
    const response = await checked(fetch(mount + '/api/cameras/presentation', { cache: 'no-store', signal }));
    const { labels, issue } = /** @type {{labels?: Record<string, unknown>, issue?: unknown}} */ (
      await readJson(response, signal, 768 * 1024)
    );
    if (
      !page.active ||
      before !== page.presentationRevision ||
      !labels ||
      Array.isArray(labels) ||
      typeof labels !== 'object'
    )
      return;
    const updates = [...devices.values()].map(camera => ({
      camera,
      value: decodePresentation(labels[camera.layoutId] ?? { alias: '', room: '' }),
    }));
    if (issue === 'presentationConflict') reportCatalogIssue(presentationConflict);
    if (issue === 'presentationInvalid' || issue === 'presentationUnreadable') return;
    let changed = false;
    for (const { camera, value } of updates) {
      if (camera.alias === value.alias && camera.room === value.room) continue;
      changed = true;
      setPresentation(camera, value);
      updateTile(camera);
    }
    if (changed) {
      renderOrder();
      updateShortcutChoices();
      syncPresentation();
    }
  } catch {
    /* The catalogue and current playback are kept until the next successful read. */
  }
}

export function updateShortcutChoices() {
  pageView.update({ shortcuts: [...devices.values()].map(camera => ({ id: camera.layoutId, name: camera.name })) });
}
