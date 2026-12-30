// Reads the list of recordings of a visible camera ahead of time, one camera at a time, beside its live picture.
import { readJson } from './bounded-json.js';
import { canUseNativeActions, isArchived, isDisplayed, samePhysical } from './live-choice.js';
import { cameraPower, devices, page, shortcut } from './live-page.js';
import { reserveCatalogConnectionRetry } from './live-policy.js';
import { archive } from './live-review.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 * @typedef {import('./live-page.js').Timer} Timer
 */

/** @type {Timer | undefined} */
let catalogueWarmupTimer;
let catalogueWakeAt = Infinity;

/** @param {number} delay */
export function scheduleCatalogueRefresh(delay) {
  if (shortcut || !page.canControl || !page.active || document.hidden || page.catalogueWarmup) return;
  const wakeAt = performance.now() + delay;
  if (wakeAt >= catalogueWakeAt) return;
  clearTimeout(catalogueWarmupTimer);
  catalogueWakeAt = wakeAt;
  catalogueWarmupTimer = setTimeout(() => {
    clearCatalogueWakeup();
    void warmCatalogue();
  }, delay);
}

export function clearCatalogueWakeup() {
  clearTimeout(catalogueWarmupTimer);
  catalogueWarmupTimer = undefined;
  catalogueWakeAt = Infinity;
}

/**
 * When the list may be read beside the pictures of these lenses: at once where nothing plays, and a moment after a
 * live picture began. A picture that is still opening goes first.
 * @param {Camera[]} lenses
 */
function pictureSettledAt(lenses) {
  let at = 0;
  for (const lens of lenses) {
    if (!lens.wanted && !lens.player) continue;
    if (!lens.live) return undefined;
    at = Math.max(at, (lens.liveSince ?? 0) + 1500);
  }
  return at;
}

async function warmCatalogue() {
  if (!page.canControl || !page.active || document.hidden) return;
  if (!page.inventoryAvailable || page.catalogueWarmup || archive.active) return;
  const now = performance.now();
  const cameras = [...devices.values()];
  /** @type {{camera: Camera, nextAt: number, priority: number}[]} */
  const candidates = [];
  for (const camera of cameras) {
    const power = cameraPower.get(camera.features?.group);
    if (
      !camera.features?.catalogWarmup ||
      power?.busy ||
      power?.on === false ||
      power?.on === null ||
      camera.features.powerPending ||
      !isDisplayed(camera) ||
      !canUseNativeActions(camera) ||
      camera.features.addressStatus !== 'ready' ||
      isArchived(camera)
    )
      continue;
    const settledAt = pictureSettledAt(cameras.filter(other => other === camera || samePhysical(other, camera)));
    if (settledAt === undefined) continue;
    const nextAt = Math.max(camera.catalogAfter ?? 0, settledAt);
    const priority =
      camera.review?.timelineVisible || camera.id === page.focusId || camera.id === page.fullscreenId
        ? 0
        : camera.live
          ? 1
          : 2;
    candidates.push({ camera, nextAt, priority });
  }
  const candidate = candidates
    .filter(value => value.nextAt <= now)
    .sort((a, b) => a.priority - b.priority || a.nextAt - b.nextAt)[0];
  if (!candidate) {
    if (candidates.length)
      scheduleCatalogueRefresh(Math.max(100, Math.min(...candidates.map(value => value.nextAt)) - now));
    return;
  }
  const { camera } = candidate;
  const controller = new AbortController();
  page.catalogueWarmup = { controller, camera };
  let retry = 30000;
  let cacheChanged = false;
  camera.review?.backgroundChanged();
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(58000)]);
    const response = await fetch(mount + '/api/devices/' + camera.id + '/catalog-warmup', {
      method: 'POST',
      headers: { 'X-Camera-Action': 'catalog-warmup' },
      signal,
    });
    const result = /** @type {{status?: string, retryInMs?: number, reason?: string}} */ (
      await readJson(response, signal, 1024 * 1024)
    );
    if (
      response.ok &&
      ['refreshed', 'fresh', 'deferred'].includes(result.status ?? '') &&
      result.retryInMs !== undefined &&
      Number.isFinite(result.retryInMs)
    ) {
      retry = Math.min(300000, Math.max(1000, result.retryInMs));
      cacheChanged = result.status !== 'deferred';
      if (result.status === 'deferred' && result.reason === 'connectionCooldown') {
        reserveCatalogConnectionRetry(camera, [...devices.values()], performance.now() + retry);
      }
    }
  } catch {
    /* The catalogue panel keeps its saved data and manual refresh. */
  } finally {
    camera.catalogAfter = Math.max(camera.catalogAfter ?? 0, performance.now() + retry + Math.random() * 1000);
    page.catalogueWarmup = undefined;
    camera.review?.backgroundChanged(cacheChanged);
    scheduleCatalogueRefresh(350);
  }
}
