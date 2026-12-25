// The clip that can be saved: which one it is, the place in it, and its download. The download reads from the same card
// as the viewing, so it stops the viewing only after the viewer agreed.
import { cameraErrors, checked } from './camera-http.js';
import { readExportReceipt } from './archive-contracts.js';

/**
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {{
 *   clip: Clip, path: string, at: number,
 *   owner: (replace: boolean) => string | undefined | Promise<string | undefined>
 * }} Selection A recording on the strip, with the time to play from and the way to read it.
 * @typedef {{explicit: boolean, path: string | undefined, owner: Selection['owner']}} Origin
 *
 * What the page shows of it.
 * @typedef {{
 *   clip: Clip | undefined, stamp: string, offset: number, bounded: boolean, preparing: boolean, asking: boolean,
 *   message: string
 * }} ClipView
 * `offset` is the place in the clip, in seconds. While the viewing is `bounded` it stops at the end of the clip.
 * `asking` waits for the viewer to agree that the viewing stops.
 *
 * @typedef {{
 *   download: () => void, prepare: () => void, keepWatching: () => void, play: () => void, continuePlayback: () => void
 * }} ClipActions `download` also cancels a download that is being prepared.
 */
/** Without a recording that can be saved. @type {ClipView} */
export const noClip = {
  clip: undefined,
  stamp: '',
  offset: 0,
  bounded: false,
  preparing: false,
  asking: false,
  message: '',
};

const stamp = new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium' });
const mb = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 1 });

/**
 * @param {{
 *   range: HTMLInputElement, show: (patch: Partial<ClipView>) => void,
 *   play: (clip: Clip, at: number) => void, continuePlayback: () => void,
 *   reading: () => boolean, suspend: () => () => void, onSettled?: () => void
 * }} options `range` is the place in the clip. Its own events tell moving it from choosing with it.
 */
export function archiveExport({ range, show, play, continuePlayback, reading, suspend, onSettled }) {
  const lifetime = new AbortController();
  /**
   * @template {keyof HTMLElementEventMap} T
   * @param {T} type
   * @param {(event: HTMLElementEventMap[T]) => void} handler
   */
  const listen = (type, handler) => range.addEventListener(type, handler, { signal: lifetime.signal });
  /** @type {Selection | undefined} */
  let selected;
  /** @type {{controller: AbortController, cachedOnly: boolean, revision: number} | undefined} */
  let request;
  /** @type {Selection | undefined} */
  let pending;
  let pinned = false;
  /** @type {{selection: Selection} | undefined} */
  let gesture;
  let discardChange = false;
  let revision = 0;
  /** @type {number | undefined} */
  let gestureFrame;

  /** @param {Clip} clip @param {number} value */
  const within = (clip, value) => Math.min(Math.max(value, 0), clip.duration);

  /** @param {Clip | undefined} clip @param {number | undefined} at @param {Origin} origin */
  function select(clip, at, { explicit, path, owner }) {
    if (!explicit && (pinned || gesture)) return;
    if (explicit) cancelGesture();
    pinned = explicit;
    // Whoever selects a recording also knows its path; without a recording there is none.
    selected = clip && {
      clip,
      path: /** @type {string} */ (path),
      owner,
      at: (explicit ? at : undefined) ?? clip.start,
    };
    show({
      clip,
      bounded: false,
      ...(clip && {
        stamp: stamp.format(clip.start * 1000),
        offset: within(clip, (at ?? clip.start) - clip.start),
      }),
    });
  }

  /** @param {Selection} snapshot @param {boolean} allowRead */
  async function prepare(snapshot, allowRead) {
    if (lifetime.signal.aborted) return;
    const controller = new AbortController();
    const cachedOnly = !allowRead && reading();
    const transfer = (request = { controller, cachedOnly, revision });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout((snapshot.clip.duration + 390) * 1000)]);
    const url = new URL(snapshot.path, location.href);
    url.searchParams.set('download', '1');
    url.searchParams.set('duration', String(snapshot.clip.duration));
    if (cachedOnly) url.searchParams.set('cached', '1');
    const restore = allowRead ? suspend() : undefined;
    show({ preparing: true, message: 'מכין קטע מ־' + stamp.format(snapshot.clip.start * 1000) + '…' });
    /** @param {boolean} replace */
    async function run(replace) {
      signal.throwIfAborted();
      if (!cachedOnly) {
        const owner = await snapshot.owner(replace);
        signal.throwIfAborted();
        if (owner) url.searchParams.set('view', owner);
      }
      const response = await checked(
        fetch(url, { method: 'POST', headers: { 'X-Camera-Action': 'download' }, signal }),
      );
      await readExportReceipt(response.body, signal, update => {
        if (request !== transfer || signal.aborted) return;
        if (update.phase === 'waiting') show({ message: 'ממתין לגישה לכרטיס הזיכרון…' });
        if (update.phase === 'reading')
          show({ message: 'קורא מהכרטיס · ' + mb.format(update.bytes / 1048576) + ' MiB' });
        if (update.phase === 'verifying') show({ message: 'מאמת את הקובץ…' });
      });
    }
    try {
      try {
        await run(false);
      } catch (error) {
        if (/** @type {{code?: string}} */ (error).code !== 'sessionExpired' || cachedOnly || signal.aborted)
          throw error;
        await run(true);
      }
      signal.throwIfAborted();
      url.searchParams.delete('view');
      url.searchParams.delete('cached');
      const link = document.createElement('a');
      link.href = url.href;
      link.download = '';
      link.click();
      show({ message: 'הקובץ אומת ונשלח להורדה.' });
    } catch (error) {
      if (request !== transfer) return;
      const { code, name, message } = /** @type {Error & {code?: string}} */ (error);
      if (code === 'exportNeedsReader') {
        if (transfer.revision === revision) {
          pending = snapshot;
          show({ asking: true, message: '' });
        } else show({ message: 'הקטע הקודם אינו זמין במטמון.' });
      } else
        show({
          message: controller.signal.aborted
            ? 'הכנת ההורדה בוטלה.'
            : name === 'TimeoutError'
              ? (cameraErrors.timedOut ?? message)
              : message,
        });
    } finally {
      if (request === transfer) {
        request = undefined;
        show({ preparing: false });
        if (!cachedOnly) onSettled?.();
        restore?.();
      }
    }
  }

  function clearConfirmation() {
    pending = undefined;
    show({ asking: false });
  }
  /** @type {ClipActions} */
  const actions = {
    download() {
      if (request) request.controller.abort();
      else if (selected && !pending) void prepare(selected, false);
    },
    prepare() {
      const snapshot = pending;
      clearConfirmation();
      if (snapshot) void prepare(snapshot, true);
    },
    keepWatching: clearConfirmation,
    play() {
      if (selected) play(selected.clip, selected.at);
    },
    continuePlayback,
  };
  function beginGesture() {
    discardChange = false;
    if (selected) gesture ??= { selection: selected };
  }

  function cancelGesture() {
    if (!gesture) return;
    gesture = undefined;
    discardChange = true;
  }

  listen('pointerdown', beginGesture);
  listen('keydown', event => {
    if (event.key === 'Escape') cancelGesture();
    else if (
      ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)
    )
      beginGesture();
  });
  listen('input', () => {
    if (discardChange || !selected) return;
    gesture ??= { selection: selected };
    show({ offset: within(selected.clip, Number(range.value)) });
  });
  listen('change', () => {
    const snapshot = gesture?.selection ?? selected;
    gesture = undefined;
    if (snapshot && !discardChange) {
      play(snapshot.clip, snapshot.clip.start + Math.min(Number(range.value), snapshot.clip.duration - 0.15));
    }
  });
  for (const event of /** @type {const} */ (['pointercancel', 'blur'])) listen(event, cancelGesture);
  listen('pointerup', () => {
    // A native range commits change before the next rendering opportunity.
    const pointerSelection = gesture;
    if (gestureFrame !== undefined) cancelAnimationFrame(gestureFrame);
    gestureFrame = requestAnimationFrame(() => {
      gestureFrame = undefined;
      if (!lifetime.signal.aborted && gesture === pointerSelection) gesture = undefined;
    });
  });

  function reset() {
    if (gestureFrame !== undefined) cancelAnimationFrame(gestureFrame);
    gestureFrame = undefined;
    request?.controller.abort();
    selected = request = pending = undefined;
    cancelGesture();
    discardChange = pinned = false;
    show(noClip);
  }
  return {
    actions,
    select,
    dispose() {
      if (!lifetime.signal.aborted) {
        lifetime.abort();
        reset();
      }
    },
    get clip() {
      return selected?.clip;
    },
    navigate() {
      revision++;
      pinned = false;
      cancelGesture();
      clearConfirmation();
      if (request && !request.cachedOnly) {
        request.controller.abort();
        request = undefined;
        show({ preparing: false, message: 'הכנת ההורדה בוטלה בעקבות שינוי הזמן.' });
      }
    },
    /** @param {Clip | undefined} clip @param {number | undefined} at @param {Origin} source */
    choose(clip, at, source) {
      revision++;
      clearConfirmation();
      // Keep the finishing transfer registered so it can restore suspended playback.
      if (request && !request.cachedOnly) request.controller.abort();
      select(clip, at, source);
    },
    /** @param {number} at @param {Clip | undefined} clip */
    position(at, clip) {
      const shown = selected?.clip;
      const inside = shown && !gesture && at >= shown.start && at <= shown.start + shown.duration;
      show({ bounded: Boolean(clip), ...(inside && { offset: at - shown.start }) });
    },
    reset,
  };
}
