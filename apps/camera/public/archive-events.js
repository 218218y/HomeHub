// Events that Xiaomi marked on the shown day, and the search for a person on other days.
import { decodeArchiveEvents, readArchiveJson } from './archive-contracts.js';
import { archiveEventImages } from './archive-event-images.js';
import { coveredPersonTimes, coveringClip, dayBounds, findPersonAcrossDays, localParts } from './archive-timeline.js';
import { checked } from './camera-http.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {import('./archive-controller.js').Target} Target
 * @typedef {{
 *   events: import('./archive-contracts.js').CameraEvent[], partial: boolean,
 *   scope?: 'device' | 'lens', checkedAt?: number
 * }} DayEvents
 */

/**
 * @template {Target} T
 * @param {HTMLElement} workspace
 * @param {{
 *   rail: () => ReturnType<typeof import('./archive-timeline.js').archiveTimeline>, signal: AbortSignal,
 *   camera: () => T | undefined, catalog: () => Catalog | undefined, visible: () => boolean, blocked: () => boolean,
 *   lookupCache: (target: T, params: URLSearchParams, signal: AbortSignal) => Promise<Catalog>,
 *   notice: (text: string, important?: boolean) => void,
 *   navigate: (at: number, options?: {resume?: boolean, person?: number | undefined}) => unknown,
 *   navigateToPerson: (at: number) => unknown, resumeNeighbours: () => void
 * }} host
 */
export function archiveEvents(
  workspace,
  {
    rail,
    signal: lifetime,
    camera,
    catalog,
    visible,
    blocked,
    lookupCache,
    notice,
    navigate,
    navigateToPerson,
    resumeNeighbours,
  },
) {
  const eventPanel = /** @type {HTMLDetailsElement | null} */ (workspace.querySelector('.archive-person-events'));
  const eventSummary = eventPanel?.querySelector('summary');
  const eventList = eventPanel?.querySelector('ul');
  /** @type {HTMLElement | null | undefined} */
  const eventNotice = eventPanel?.querySelector('.archive-events-notice');
  /** @type {(AbortController & {day: string, result?: Promise<DayEvents>}) | undefined} */
  let eventRequest;
  /** @type {DayEvents | undefined} */
  let eventResult;
  /** @type {string | null | undefined} */
  let eventDay;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let eventTimer;
  let eventRetryAt = 0;
  /** @type {string | undefined} */
  let eventError;
  /** @type {Map<string, {result: DayEvents, expires: number, until: number, dayEnd: number}>} */
  const eventCache = new Map();
  /** @type {AbortController | undefined} */
  let personSearch;
  /** @type {string | undefined} */
  let eventScope;
  const eventImages = archiveEventImages(eventPanel);

  function render() {
    const content = eventPanel?.querySelector('.archive-event-content');
    if (!eventList || !eventNotice || !eventSummary || !content) return;
    eventImages.stop();
    const scroll = content.scrollTop;
    eventList.replaceChildren();
    if (!eventResult || !eventDay) {
      rail().setPersonEvents([]);
      eventNotice.textContent = eventError ?? 'סימוני Xiaomi נטענים כשהציר פתוח.';
      eventSummary.title = eventNotice.textContent;
      return;
    }
    const entries = eventResult.events.map(event => {
      const at = Math.floor(event.atMs / 1000);
      return { at, kind: event.kind, imageRef: event.imageRef, available: !!coveringClip(catalog()?.clips ?? [], at) };
    });
    rail().setPersonEvents(coveredPersonTimes(eventDay, catalog()?.clips ?? [], eventResult.events), {
      ready: !eventResult.partial,
    });
    const source = entries.length ? 'סיווג מענן Xiaomi' : 'ענן Xiaomi לא החזיר סימוני אירועים.';
    eventNotice.textContent = [
      source,
      eventResult.scope === 'device' && 'לכל המצלמה',
      eventResult.partial && 'מידע חלקי',
      eventError && 'העדכון נכשל · מוצגים סימונים מהבדיקה הקודמת',
    ]
      .filter(Boolean)
      .join(' · ');
    eventSummary.title = eventNotice.textContent;
    for (const { at, kind, imageRef, available } of entries.toReversed()) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button';
      button.dataset.kind = kind;
      button.disabled = !available;
      const time = document.createElement('time');
      time.dir = 'ltr';
      time.textContent = localParts(at).time;
      const label = document.createElement('span');
      label.className = 'archive-event-label';
      label.append(time, { person: 'אדם', motion: 'תנועה', unknown: 'סוג לא ידוע' }[kind]);
      if (!available) label.append(' · אין כיסוי בכרטיס');
      button.append(label);
      const shown = camera();
      if (shown && /^[a-f0-9]{64}$/.test(imageRef ?? '')) {
        const thumbnail = document.createElement('span');
        thumbnail.className = 'archive-event-thumbnail';
        const image = document.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        image.dataset.url = mount + '/api/devices/' + shown.id + '/event-image?ref=' + imageRef;
        const fallback = document.createElement('span');
        fallback.textContent = 'תמונה לא זמינה';
        fallback.className = 'archive-event-image-fallback';
        thumbnail.append(image, fallback);
        button.append(thumbnail);
      }
      button.addEventListener(
        'click',
        () => void (kind === 'person' ? navigateToPerson(at) : navigate(at, { resume: true })),
      );
      row.append(button);
      eventList.append(row);
    }
    content.scrollTop = scroll;
    eventImages.watch();
  }

  function schedule() {
    clearTimeout(eventTimer);
    if (!lifetime.aborted && visible() && !document.hidden) resumeNeighbours();
    if (
      lifetime.aborted ||
      !eventDay ||
      !camera()?.features?.eventMetadata ||
      eventRequest ||
      personSearch ||
      !visible() ||
      document.hidden
    )
      return;
    eventTimer = setTimeout(load, Math.max(0, eventRetryAt - Date.now()));
  }

  /** @param {string} day */
  function cachedEvents(day) {
    const entry = eventCache.get(day);
    const now = Date.now();
    // A cached "today" result must not stand in for the completed day after midnight.
    return entry && entry.expires > now && (now < entry.dayEnd || entry.until === entry.dayEnd) ? entry : undefined;
  }

  /** @param {T} target @param {string} day @param {AbortSignal} signal @returns {Promise<DayEvents>} */
  async function fetchDay(target, day, signal) {
    const cached = cachedEvents(day);
    if (cached) return cached.result;
    const [first, last] = dayBounds(day);
    const begin = first * 1000;
    const end = last * 1000;
    const until = Math.min(end, Math.floor(Date.now() / 30000) * 30000);
    if (until <= begin) return { events: [], partial: false };
    const query = new URLSearchParams({ begin: String(begin), end: String(until) });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15500)]);
    const response = await checked(
      fetch(mount + '/api/devices/' + target.id + '/events?' + query, { signal: deadline }),
    );
    const result = await readArchiveJson(response, deadline, value => decodeArchiveEvents(value, begin, until));
    deadline.throwIfAborted();
    const expires = Date.now() + (result.partial ? 45000 : end > Date.now() ? 120000 : 600000);
    eventCache.delete(day);
    eventCache.set(day, { result, expires, until, dayEnd: end });
    const [oldest] = eventCache.keys();
    if (eventCache.size > 64 && oldest !== undefined) eventCache.delete(oldest);
    return result;
  }

  async function load() {
    const day = eventDay;
    const target = camera();
    if (!day || !target) return;
    /** @type {NonNullable<typeof eventRequest>} */
    const request = Object.assign(new AbortController(), { day });
    eventRequest = request;
    if (!eventResult && eventNotice) eventNotice.textContent = 'בודק סימוני אירועים…';
    try {
      const result = await (request.result = fetchDay(target, day, request.signal));
      if (eventRequest !== request) return;
      eventResult = result;
      eventError = undefined;
      eventRetryAt = cachedEvents(day)?.expires ?? Date.now() + 120000;
      render();
    } catch (error) {
      if (eventRequest !== request) return;
      const { code, message } = /** @type {Error & {code?: string}} */ (error);
      eventError = code ? message : 'טעינת הסימונים מ־Xiaomi לא הצליחה.';
      eventRetryAt = Date.now() + 45000;
      render();
    } finally {
      if (eventRequest === request) {
        eventRequest = undefined;
        schedule();
      }
    }
  }

  function cancelSearch() {
    if (!personSearch) return;
    personSearch.abort();
    personSearch = undefined;
    rail().setPersonNavigation({ busy: false });
    schedule();
  }

  /**
   * @param {number} direction
   * @param {number} reference
   * @param {number | undefined} anchor
   * @param {string | undefined} day
   */
  async function search(direction, reference, anchor, day) {
    const target = camera(),
      initial = catalog();
    if (personSearch || !target?.features?.eventMetadata || !initial?.date || !day || blocked()) return;
    const request = (personSearch = new AbortController());
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45000)]);
    // Share the day cache with timeline refreshes. Only one lookup at a time
    // per controller, and no direct camera/SD session until a target is found.
    clearTimeout(eventTimer);
    if (eventRequest && eventRequest.day !== day) {
      eventRequest.abort();
      eventRequest = undefined;
    }
    rail().setPersonNavigation({ busy: true });
    notice('מחפש זיהויי אדם בימים הסמוכים…');
    let found;
    try {
      found = await findPersonAcrossDays({
        day,
        days: initial.days,
        direction,
        reference,
        anchor,
        signal,
        async readDay(date) {
          const catalog =
            date === initial.date ? initial : await lookupCache(target, new URLSearchParams({ date }), signal);
          if (catalog.date !== date || catalog.catalogStatus === 'miss')
            throw new Error('קטלוג ההקלטות אינו זמין ליום ' + date + '. רעננו את הקטלוג ונסו שוב.');
          if (eventScope && catalog.catalogScope && catalog.catalogScope !== eventScope)
            throw new Error('קטלוג ההקלטות השתנה. רעננו את הקטלוג ונסו שוב.');
          if (!catalog.clips.length) return { clips: [], events: [], partial: false };
          const pending = eventRequest?.day === date ? eventRequest.result : undefined;
          const result = await (pending ?? fetchDay(target, date, signal));
          signal.throwIfAborted();
          if (eventDay === date) {
            eventResult = result;
            eventError = undefined;
            eventRetryAt = cachedEvents(date)?.expires ?? Date.now() + 120000;
            render();
          }
          return { clips: catalog.clips, events: result.events, partial: result.partial };
        },
      });
      if (personSearch !== request || blocked()) return;
      if (found.incomplete)
        notice('מידע זיהויי האדם חלקי ביום ' + found.incomplete + '. לא ניתן לוודא את האירוע הבא בסדר. נסו שוב.', true);
      else if (found.at === undefined) notice('לא נמצא זיהוי אדם נוסף בכיוון המבוקש בימי ההקלטות הידועים.', true);
    } catch (error) {
      if (personSearch !== request) return;
      const { name, message } = /** @type {Error} */ (error);
      notice(
        name === 'TimeoutError' ? 'החיפוש ארך זמן רב. לחצו שוב להמשך החיפוש באמצעות המידע שכבר נטען.' : message,
        true,
      );
    } finally {
      if (personSearch === request) {
        personSearch = undefined;
        rail().setPersonNavigation({ busy: false });
        schedule();
      }
    }
    if (!request.signal.aborted && !signal.aborted && camera() === target && !blocked() && found?.at !== undefined) {
      void navigate(found.start, { resume: true, person: found.at });
    }
  }

  document.addEventListener('visibilitychange', schedule, { signal: lifetime });

  /** Forgets the shown day. The days that were read stay known. */
  function clear() {
    eventRequest?.abort();
    clearTimeout(eventTimer);
    eventDay = eventRequest = eventResult = eventError = undefined;
    eventRetryAt = 0;
    if (!eventPanel) return;
    eventPanel.open = false;
    render();
  }

  return {
    supported: Boolean(eventPanel),
    fetchDay,
    schedule,
    search,
    cancelSearch,
    clear,
    pause: () => clearTimeout(eventTimer),
    dispose: eventImages.dispose,
    get scope() {
      return eventScope;
    },
    get busy() {
      return Boolean(eventRequest || personSearch);
    },
    forget() {
      eventCache.clear();
      eventScope = undefined;
    },
    /**
     * Another card, or another camera, holds the list: nothing that was read belongs to it.
     * @param {string | undefined} next
     */
    changeScope(next) {
      const changed = Boolean(next && eventScope && next !== eventScope);
      if (changed) {
        cancelSearch();
        eventRequest?.abort();
        eventCache.clear();
        eventDay = eventRequest = eventResult = eventError = undefined;
        eventRetryAt = 0;
      }
      if (next) eventScope = next;
      return changed;
    },
    /** @param {string} day @param {Clip[]} clips */
    people: (day, clips) =>
      eventResult && eventDay === day ? coveredPersonTimes(day, clips, eventResult.events) : undefined,
    /** @param {string | null | undefined} day @param {boolean} unavailable */
    showDay(day, unavailable) {
      if (!eventPanel || eventPanel.hidden) return;
      if (unavailable) {
        cancelSearch();
        clear();
      } else if (eventDay !== day) {
        cancelSearch();
        eventRequest?.abort();
        eventDay = day;
        eventRequest = eventError = undefined;
        const cached = eventDay ? cachedEvents(eventDay) : undefined;
        eventResult = cached?.result;
        eventRetryAt = cached?.expires ?? 0;
        render();
      } else if (eventResult) render();
      schedule();
    },
    /** @param {boolean} supported */
    setSupported(supported) {
      if (!supported) {
        if (eventPanel) eventPanel.open = false;
        eventImages.stop();
        cancelSearch();
        eventRequest?.abort();
        clearTimeout(eventTimer);
        eventRequest = undefined;
      }
      if (eventPanel) eventPanel.hidden = !supported;
      rail().setPersonNavigation({ supported: Boolean(eventPanel && supported) });
    },
  };
}
