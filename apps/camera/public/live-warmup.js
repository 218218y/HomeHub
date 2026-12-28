// Reads the list of recordings of a visible camera ahead of time, one camera at a time.
import { readJson } from './bounded-json.js';
import { canUseNativeActions, isArchived, isDisplayed } from './live-choice.js';
import { cameraPower, devices, liveTab, page, shortcut } from './live-page.js';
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

async function warmCatalogue() {
  if (!page.canControl || !page.active || document.hidden) return;
  if (!page.inventoryAvailable || page.catalogueWarmup || archive.active) return;
  const now = performance.now();
  const showing = page.cardReview?.timelineVisible ? page.cardReview.camera : undefined;
  const cameras = [...devices.values()];
  const occupiedGroups = new Set(
    cameras
      .filter(camera => camera.wanted || camera.player)
      .map(camera => camera.features?.group)
      .filter(Boolean),
  );
  /** @type {{camera: Camera, viaLive: boolean, nextAt: number, priority: number}[]} */
  const candidates = [];
  for (const camera of cameras) {
    const power = cameraPower.get(camera.features?.group);
    if (
      power?.busy ||
      power?.on === false ||
      power?.on === null ||
      camera.features?.powerPending ||
      !isDisplayed(camera) ||
      !canUseNativeActions(camera) ||
      camera.features?.addressStatus !== 'ready' ||
      isArchived(camera)
    )
      continue;
    const live =
      camera.features.catalogLiveTrial &&
      camera.native &&
      !camera.sharedNative &&
      camera.live &&
      camera.catalogUnsupportedPlayer !== camera.player;
    const idle =
      camera.features.catalogWarmup && !camera.wanted && !camera.player && !occupiedGroups.has(camera.features.group);
    if (!live && !idle) continue;
    const nextAt = live
      ? Math.max(camera.catalogLiveAfter ?? 0, (camera.liveSince ?? 0) + 1500)
      : (camera.catalogIdleAfter ?? 0);
    const priority =
      camera === showing || camera.id === page.focusId || camera.id === page.fullscreenId ? 0 : live ? 1 : 2;
    candidates.push({ camera, viaLive: Boolean(live), nextAt, priority });
  }
  const candidate = candidates
    .filter(value => value.nextAt <= now)
    .sort((a, b) => a.priority - b.priority || a.nextAt - b.nextAt)[0];
  if (!candidate) {
    if (candidates.length)
      scheduleCatalogueRefresh(Math.max(100, Math.min(...candidates.map(value => value.nextAt)) - now));
    return;
  }
  const { camera, viaLive } = candidate;
  const action = viaLive ? 'catalog-live' : 'catalog-warmup';
  const deadline = viaLive ? 'catalogLiveAfter' : 'catalogIdleAfter';
  const player = camera.player;
  const controller = new AbortController();
  page.catalogueWarmup = { controller, camera, viaLive };
  let retry = 30000;
  let cacheChanged = false;
  camera.review?.backgroundChanged();
  try {
    /** @type {Record<string, string>} */
    const headers = { 'X-Camera-Action': action };
    const body = viaLive ? JSON.stringify({ view: camera.owner, tab: liveTab }) : undefined;
    if (body) headers['Content-Type'] = 'application/json';
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(58000)]);
    const response = await fetch(mount + '/api/devices/' + camera.id + '/' + action, {
      method: 'POST',
      headers,
      ...(body && { body }),
      signal,
    });
    const result = /** @type {{status?: string, retryInMs?: number, reason?: string, error?: string}} */ (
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
      if (!viaLive && result.status === 'deferred' && result.reason === 'connectionCooldown') {
        reserveCatalogConnectionRetry(camera, [...devices.values()], performance.now() + retry);
      }
    } else if (viaLive && ['unsupported', 'sessionExpired'].includes(result.error ?? '') && camera.player === player) {
      camera.catalogUnsupportedPlayer = player;
    }
  } catch {
    /* The catalogue panel keeps its saved data and manual refresh. */
  } finally {
    camera[deadline] = Math.max(camera[deadline] ?? 0, performance.now() + retry + Math.random() * 1000);
    page.catalogueWarmup = undefined;
    camera.review?.backgroundChanged(cacheChanged);
    scheduleCatalogueRefresh(350);
  }
}
