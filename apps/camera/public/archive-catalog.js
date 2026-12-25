// The list of recordings of the shown day: reading it, drawing it, and following the clock into the next day.
import { localParts } from './archive-timeline.js';
import { catalogNotice } from './camera-http.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 */

/** @template {import('./archive-controller.js').Target} T @param {import('./archive-parts.js').Archive<T>} archive */
export function archiveCatalog(archive) {
  const { state, externalFullscreen, onCatalog, requests, lifetime, blocked, status, beforeRead, onReadOutcome } =
    archive;

  /** @param {Catalog} result @param {number | undefined} at */
  function showCatalog(result, at, preservePosition = false) {
    if (archive.events.changeScope(result.catalogScope)) archive.neighbours.clear();
    else if (state.data?.date && state.data.date !== result.date && state.data.catalogStatus !== 'miss')
      archive.neighbours.keep(
        state.data.date,
        state.data.clips,
        archive.events.people(state.data.date, state.data.clips),
      );
    state.data = result;
    const unavailable = Boolean(externalFullscreen) && result.catalogStatus === 'miss';
    if (unavailable) archive.rail.hide();
    else archive.rail.setDay(result, at, { preservePosition });
    archive.events.showDay(result.date, unavailable);
    onCatalog(result, at);
  }

  /** @param {number} at */
  function updateRail(at) {
    archive.rail.position(at);
    const date = localParts(at).date;
    if (
      !state.data ||
      state.data.date === date ||
      (state.rollover?.date === date && Date.now() < (state.rollover.retryAt ?? Infinity))
    )
      return;
    state.rollover?.abort();
    /** @type {NonNullable<typeof state.rollover>} */
    const request = Object.assign(new AbortController(), { date });
    state.rollover = request;
    // While the refreshed day is pending, draw only coverage already known across midnight.
    archive.rail.setDay({ ...state.data, date, catalogStatus: 'partial' }, at);
    const target = state.camera;
    if (!target) return;
    void requests
      .lookupCache(target, new URLSearchParams({ date }), request.signal)
      .then(result => {
        if (
          state.rollover !== request ||
          result.catalogStatus === 'miss' ||
          localParts(state.presentedAt ?? at).date !== date
        )
          return;
        showCatalog(result, state.presentedAt ?? at);
      })
      .catch(() => {})
      .finally(() => {
        if (state.rollover === request) request.retryAt = Date.now() + 15000;
      });
  }

  /** @param {Catalog} result @param {string | undefined} date @param {boolean} preservePosition */
  function showLoadedCatalog(result, date, preservePosition) {
    const known = state.data;
    const age = Date.now() - Date.parse(known?.checkedAt ?? '');
    const retained =
      result.catalogStatus === 'miss' &&
      known !== undefined &&
      result.catalogScope &&
      known.catalogScope === result.catalogScope &&
      (!date || known.date === date) &&
      known.catalogStatus !== 'miss' &&
      age >= 0 &&
      age < 60 * 60 * 1000;
    const selected = result.date ?? date ?? (retained ? known.date : localParts(Date.now() / 1000).date);
    /** @type {Catalog} */
    const displayed = retained
      ? {
          ...result,
          ...known,
          date: selected,
          catalogStatus: 'stale',
          refreshing: result.refreshing,
          lastRefresh: result.lastRefresh,
        }
      : { ...result, date: selected };
    showCatalog(
      displayed,
      localParts(state.requestedAt ?? 1).date === selected ? state.requestedAt : undefined,
      preservePosition,
    );
    return displayed;
  }

  /** @param {Catalog} displayed */
  function catalogMessage(displayed) {
    if (displayed.refreshing) return 'רשימת ההקלטות מתעדכנת…';
    if (displayed.catalogStatus === 'miss') return 'רשימת ההקלטות עדיין אינה זמינה.';
    return catalogNotice(displayed) || (!displayed.clips.length ? 'אין הקלטות זמינות ביום שנבחר.' : '');
  }

  /**
   * @param {{date?: string | undefined, quiet?: boolean}} [options]
   * @returns {Promise<Partial<Catalog> | undefined>}
   */
  async function readCached({ date, quiet = false } = {}) {
    if (lifetime.signal.aborted || !state.camera || blocked()) return;
    if (date && state.data?.date !== date) archive.events.cancelSearch();
    const target = state.camera;
    state.catalogRequest?.abort();
    const { signal } = (state.catalogRequest = new AbortController());
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    const updateNotice = !quiet || status.textContent === state.lastCacheNotice;
    if (!quiet) archive.setNotice('בודק זמינות הקלטות…');
    try {
      const result = await requests.lookupCache(target, params, signal);
      signal.throwIfAborted();
      const displayed = showLoadedCatalog(result, date, true);
      if (updateNotice) archive.setNotice(catalogMessage(displayed));
      state.lastCacheNotice = catalogMessage(displayed);
      return displayed;
    } catch (error) {
      if (signal.aborted) return;
      const { code, message } = /** @type {Error & {code?: string}} */ (error);
      if (code === 'unsupported' || code === 'sessionExpired' || code === 'unverifiedBuild') {
        /** @type {Catalog} */
        const missing = {
          date: null,
          clips: [],
          days: [],
          eventDays: [],
          timeZone: 'Asia/Jerusalem',
          catalogStatus: 'miss',
        };
        showLoadedCatalog(missing, date, false);
      } else if (state.data && (!date || state.data.date === date) && state.data.catalogStatus !== 'miss') {
        showCatalog({ ...state.data, catalogStatus: 'stale' }, undefined, true);
      }
      if (!quiet) archive.setNotice(message, true);
      return state.data ?? { catalogStatus: 'miss' };
    }
  }

  /** @param {{date?: string | undefined, refresh?: boolean}} [options] */
  async function load({ date, refresh = false } = {}) {
    if (lifetime.signal.aborted || !state.camera || blocked()) return;
    const target = state.camera;
    const { signal } = archive.navigate();
    state.mediaLease?.abort();
    archive.player.reset();
    archive.selectClip(undefined);
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (refresh) params.set('refresh', '1');
    archive.setNotice('טוען הקלטות מכרטיס הזיכרון…');
    try {
      await beforeRead?.(signal, 'catalog');
      signal.throwIfAborted();
      const { result } = await requests.lookup(target, params, signal);
      signal.throwIfAborted();
      const displayed = showLoadedCatalog(result, date, false);
      archive.setNotice(catalogMessage(displayed));
      if (onReadOutcome) onReadOutcome('catalog');
      else archive.release();
      return displayed;
    } catch (error) {
      if (signal.aborted) return;
      if (state.data && (!date || state.data.date === date) && state.data.catalogStatus !== 'miss') {
        showCatalog({ ...state.data, catalogStatus: 'stale' }, undefined, true);
      }
      archive.setNotice(/** @type {Error} */ (error).message, true);
      if (onReadOutcome) onReadOutcome('catalog-error');
      else archive.releaseReader();
    }
  }

  return { showCatalog, updateRail, readCached, load };
}
