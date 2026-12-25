// How a workspace of recordings stands on the screen: its full screen, the timeline that lies over the picture and folds
// away, the panels that open from it, and the texts over the picture.
import { bindFullscreen } from './fullscreen.js';
import { bindPlaybackActivity } from './playback-controls.js';

/** @typedef {import('./archive-view.js').Menu} Menu */

const foldDelayMs = 250;

/**
 * The timeline is independent of activity on the image or its playback controls.
 * @param {import('./camera-shell.js').ArchiveWorkspace} view
 * @param {{
 *   initiallyActive?: boolean, externalFullscreen?: boolean | undefined,
 *   onTimelineVisibility?: ((visible: boolean) => void) | undefined,
 *   onFullscreenChange?: ((full: boolean) => void) | undefined
 * }} [options] With `externalFullscreen` the workspace lies over a picture that opens in full screen by itself.
 */
export function archivePresentation(
  view,
  { initiallyActive = true, externalFullscreen, onTimelineVisibility, onFullscreenChange } = {},
) {
  const { host, screen, overlay, trigger } = view;
  const lifetime = new AbortController();
  /**
   * @template {keyof HTMLElementEventMap} T
   * @param {HTMLElement} target
   * @param {T} type
   * @param {(event: HTMLElementEventMap[T]) => void} handler
   * @param {AddEventListenerOptions} [options]
   */
  const listen = (target, type, handler, options = {}) =>
    target.addEventListener(type, handler, { ...options, signal: lifetime.signal });
  /** @type {Set<number>} */
  const pressed = new Set();
  let active = false,
    externalFull = false,
    timelineOpen = false,
    pinned = false,
    announced = false;
  /** @type {Menu | undefined} */
  let menu;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideTimer;
  /** @type {AbortController | undefined} */
  let listeners;
  /** @type {ReturnType<typeof bindPlaybackActivity> | undefined} */
  let activity;
  const viewer = externalFullscreen ? undefined : bindFullscreen(host, view.fullscreen, fullscreenState);
  const inFullscreen = () => (externalFullscreen ? externalFull : Boolean(viewer?.active));
  const floats = () => externalFullscreen || inFullscreen();
  /** The buttons of the player move between the timeline and the picture. */
  const areas = () => [overlay, trigger, host.querySelector('.recording-controls')];
  /** @returns {HTMLElement | null} */
  const openSpeeds = () => host.querySelector('.recording-speed-menu:popover-open');

  /**
   * Opens one of the panels, or closes the open one.
   * @param {Menu | undefined} next
   * @param {boolean} focus Whether the button of the panel that closes takes the focus.
   */
  function chooseMenu(next, focus = false) {
    if (lifetime.signal.aborted || menu === next) return;
    if (focus) {
      /** @type {HTMLElement | null} */
      const button = overlay.querySelector(`[data-archive-popover="${menu}"] > summary`);
      button?.focus({ preventScroll: true });
    }
    menu = next;
    view.update({ menu });
  }

  /** @param {boolean} open */
  function setTimeline(open) {
    if (lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    timelineOpen = open;
    host.classList.toggle('timeline-open', open);
    if (!open && floats()) chooseMenu(undefined);
    view.update({ timelineOpen, folded: floats() && !open });
    if (floats()) measure();
    onTimelineVisibility?.(active && (!floats() || open));
  }

  function measure() {
    if (lifetime.signal.aborted) return;
    const height = timelineOpen ? Math.ceil(overlay.getBoundingClientRect().height) : 0;
    host.style.setProperty('--viewer-timeline-height', height + 'px');
  }
  const resize = new ResizeObserver(measure);

  /** @param {boolean} full */
  function fullscreenState(full) {
    if (lifetime.signal.aborted) return;
    chooseMenu(undefined);
    openSpeeds()?.hidePopover();
    pinned = false;
    pressed.clear();
    setTimeline(false);
    const floating = full || Boolean(externalFullscreen && active);
    view.update({ full, floating });
    if (floating) {
      measure();
      resize.observe(overlay);
    } else {
      resize.disconnect();
      host.style.removeProperty('--viewer-timeline-height');
    }
    if (active) activity?.reveal();
    onFullscreenChange?.(full);
  }

  /** @param {EventTarget | null} target */
  const withinTimeline = target => target instanceof Node && areas().some(area => area?.contains(target));
  function scheduleHide() {
    if (!active || lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      const held =
        pinned ||
        pressed.size > 0 ||
        menu !== undefined ||
        openSpeeds() !== null ||
        areas().some(area => area?.matches(':hover')) ||
        overlay.querySelector(':focus-visible') !== null;
      if (active && !held) setTimeline(false);
    }, foldDelayMs);
  }
  for (const area of [trigger, overlay])
    listen(area, 'pointerenter', event => {
      if (active && floats() && event.pointerType === 'mouse') setTimeline(true);
    });
  listen(host, 'pointerout', event => {
    if (active && floats() && withinTimeline(event.target) && !withinTimeline(event.relatedTarget)) scheduleHide();
  });
  function toggleTimeline() {
    if (!active || lifetime.signal.aborted) return;
    pinned = !pinned;
    setTimeline(pinned);
  }
  listen(
    host,
    'pointerdown',
    event => {
      if (!active || !floats()) return;
      const target = /** @type {Node} */ (event.target);
      if (!withinTimeline(target)) {
        pinned = false;
        setTimeline(false);
      } else if (!trigger.contains(target)) pressed.add(event.pointerId);
    },
    { capture: true },
  );
  listen(overlay, 'focusout', event => {
    if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
  });
  listen(host, 'keydown', event => {
    if (event.key !== 'Escape' || !active || !withinTimeline(event.target) || openSpeeds()) return;
    if (menu) {
      event.preventDefault();
      chooseMenu(undefined, true);
      return;
    }
    if (!floats() || !timelineOpen) return;
    event.preventDefault();
    pinned = false;
    trigger.focus({ preventScroll: true });
    setTimeline(false);
  });
  function toggleFullscreen() {
    if (active) void viewer?.toggle();
  }
  if (viewer)
    listen(screen, 'dblclick', event => {
      if (!active || /** @type {Element} */ (event.target).closest('button')) return;
      event.preventDefault();
      toggleFullscreen();
    });
  function open() {
    if (active || lifetime.signal.aborted) return;
    active = true;
    listeners = new AbortController();
    const { signal } = listeners;
    activity = bindPlaybackActivity(host, { className: 'archive-playback-active', signal });
    activity.reveal();
    for (const type of /** @type {const} */ (['pointerup', 'pointercancel']))
      window.addEventListener(
        type,
        event => {
          if (pressed.delete(event.pointerId)) scheduleHide();
        },
        { signal },
      );
    window.addEventListener(
      'blur',
      () => {
        pressed.clear();
        scheduleHide();
      },
      { signal },
    );
    fullscreenState(inFullscreen());
  }
  function close() {
    if (lifetime.signal.aborted) return;
    active = false;
    externalFull = false;
    listeners?.abort();
    fullscreenState(false);
    void viewer?.close(false);
  }
  if (initiallyActive) open();

  return {
    get fullscreen() {
      return inFullscreen();
    },
    get timelineVisible() {
      return timelineOpen;
    },
    open,
    revealTimeline() {
      if (active && floats()) setTimeline(true);
    },
    toggleTimeline,
    toggleFullscreen,
    chooseMenu,
    /** @param {Menu} name */
    closeMenu(name, focus = false) {
      if (menu === name) chooseMenu(undefined, focus);
    },
    /** @param {boolean} full */
    setFullscreen(full) {
      if (lifetime.signal.aborted || !externalFullscreen || externalFull === full) return;
      externalFull = full;
      if (active) fullscreenState(full);
    },
    close,
    dispose() {
      if (lifetime.signal.aborted) return;
      close();
      lifetime.abort();
      clearTimeout(hideTimer);
      resize.disconnect();
    },
    /** @param {number | null} at @param {(at: number) => string} format */
    preview(at, format) {
      if (lifetime.signal.aborted) return;
      announced = false;
      view.update({ preview: at === null ? undefined : { text: format(at), notice: false } });
    },
    /** Shows a short notice over the picture until it is cleared or the viewer points at a time.
     * @param {string} text */
    announce(text) {
      if (!text && !announced) return;
      announced = Boolean(text);
      view.update({ preview: text ? { text, notice: true } : undefined });
    },
    exitFullscreen() {
      void viewer?.close();
    },
  };
}
