import { bindPlaybackActivity } from './playback-controls.js';

import { bindFullscreen } from './fullscreen.js';
export { bindFullscreen } from './fullscreen.js';

// Open menus above the bottom dock, without clipping them to a small camera tile.
// Native top-layer popovers also work when the camera is in native fullscreen.
/** @param {HTMLElement} overlay */
function archiveMenus(overlay) {
  const lifetime = new AbortController();
  const menus = [
    .../** @type {NodeListOf<HTMLDetailsElement>} */ (overlay.querySelectorAll('details[data-archive-popover]')),
  ];
  /** @type {{details: HTMLDetailsElement, content: HTMLElement} | undefined} */
  let shown;
  /** @type {AbortController | undefined} */
  let listeners;
  /** @type {ResizeObserver | undefined} */
  let resize;
  /** @param {Element} details */
  const summaryOf = details => /** @type {HTMLElement} */ (details.querySelector('summary'));
  function close() {
    if (!shown) return;
    const { details, content } = shown;
    shown = undefined;
    listeners?.abort();
    resize?.disconnect();
    if (content.matches(':popover-open')) content.hidePopover();
    details.open = false;
  }
  function position() {
    if (!shown) return;
    const { details, content } = shown;
    const anchor = summaryOf(details).getBoundingClientRect();
    const dock = (details.closest('.archive-day-rail') || overlay).getBoundingClientRect();
    if (!anchor.width || !anchor.height) {
      close();
      return;
    }
    const margin = 8;
    if (content.classList.contains('archive-event-content')) {
      const workspace = overlay.closest('.camera-card, .review-video, .archive-playback');
      const surface =
        workspace?.querySelector('.archive-screen:not([hidden])') ??
        workspace?.querySelector('.tile-screen') ??
        workspace;
      const bounds = surface?.getBoundingClientRect();
      if (bounds && bounds.width && bounds.height) {
        const top = Math.max(margin, bounds.top + margin);
        const bottom = Math.min(innerHeight - margin, dock.top - margin, bounds.bottom - margin);
        if (bottom - top >= 100) {
          content.style.maxHeight = bottom - top + 'px';
          content.style.width = Math.min(300, Math.max(140, bounds.width - 2 * margin), innerWidth - 2 * margin) + 'px';
          const width = content.getBoundingClientRect().width;
          content.style.left = Math.max(margin, Math.min(bounds.left + margin, innerWidth - width - margin)) + 'px';
          content.style.top = top + 'px';
          return;
        }
      }
      content.style.removeProperty('width');
    }
    const above = dock.top - 2 * margin;
    const below = innerHeight - dock.bottom - 2 * margin;
    const upward = above >= Math.min(180, below);
    const room = upward ? above : below;
    content.style.maxHeight = Math.max(44, Math.min(280, room)) + 'px';
    const { width, height } = content.getBoundingClientRect();
    const left = Math.max(margin, Math.min(anchor.right - width, innerWidth - width - margin));
    const top = Math.max(
      margin,
      Math.min(upward ? dock.top - height - margin : dock.bottom + margin, innerHeight - height - margin),
    );
    content.style.left = left + 'px';
    content.style.top = top + 'px';
  }
  /** @param {HTMLDetailsElement} details */
  function open(details) {
    if (lifetime.signal.aborted || shown?.details === details) return;
    close();
    /** @type {HTMLElement | null} */
    const content = details.querySelector(':scope > [popover]');
    if (!content || overlay.inert || overlay.hidden) {
      details.open = false;
      return;
    }
    for (const menu of menus) if (menu !== details) menu.open = false;
    content.showPopover();
    shown = { details, content };
    listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener(
      'pointerdown',
      event => {
        if (!details.contains(/** @type {Node} */ (event.target))) close();
      },
      { capture: true, signal },
    );
    window.addEventListener('resize', position, { signal });
    window.addEventListener('scroll', position, { capture: true, signal });
    resize = new ResizeObserver(position);
    resize.observe(overlay);
    resize.observe(content);
    resize.observe(summaryOf(details));
    position();
  }
  for (const details of menus)
    details.addEventListener(
      'toggle',
      () => {
        if (details.open) open(details);
        else if (shown?.details === details) close();
      },
      { signal: lifetime.signal },
    );
  /** @type {HTMLDetailsElement | null} */
  const info = overlay.querySelector('.camera-archive-information');
  const dispose = () => {
    lifetime.abort();
    close();
  };
  if (!info) return { close, dispose };
  /** @param {string} selector */
  const part = selector => /** @type {HTMLElement} */ (overlay.querySelector(selector));
  const summary = summaryOf(info);
  const status = part('.archive-navigation-status');
  const playerStatus = part('.archive-player-status');
  const alert = part('.camera-archive-alert');
  const announcement = part('.camera-archive-announcement');
  const update = () => {
    if (lifetime.signal.aborted) return;
    const message = status.textContent || playerStatus.textContent;
    const label = 'פרטי הקלטות ואפשרויות נוספות';
    summary.title = message ? label + ' · ' + message : label;
    alert.textContent = status.textContent;
    alert.title = status.textContent ?? '';
    alert.hidden = !status.hasAttribute('data-important') || !status.textContent;
    if (announcement.textContent !== message) announcement.textContent = message;
  };
  alert.addEventListener(
    'click',
    () => {
      info.open = true;
      summary.focus({ preventScroll: true });
    },
    { signal: lifetime.signal },
  );
  const observer = new MutationObserver(update);
  observer.observe(status, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-important'],
  });
  observer.observe(playerStatus, { childList: true, characterData: true, subtree: true });
  update();
  return {
    close,
    dispose() {
      dispose();
      observer.disconnect();
    },
  };
}

// The timeline is independent of activity on the image or its playback controls.
/**
 * @param {HTMLElement} workspace
 * @param {{
 *   initiallyActive?: boolean, externalFullscreen?: boolean | undefined,
 *   onTimelineVisibility?: ((visible: boolean) => void) | undefined,
 *   onFullscreenChange?: ((full: boolean) => void) | undefined
 * }} [options]
 */
export function archivePresentation(
  workspace,
  { initiallyActive = true, externalFullscreen, onTimelineVisibility, onFullscreenChange } = {},
) {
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
  /** @param {string} selector */
  const part = selector => /** @type {HTMLElement} */ (workspace.querySelector(selector));
  const screen = part('.archive-screen');
  const overlay = part('.archive-overlay');
  const trigger = part('.archive-timeline-trigger');
  const timePreview = part('.archive-time-preview');
  /** @type {HTMLButtonElement | null} */
  const button = screen.querySelector('.archive-fullscreen');
  const transport = /** @type {HTMLElement} */ (overlay.querySelector('.recording-controls'));
  const transportHome = transport.parentElement;
  const menus = archiveMenus(overlay);
  /** @type {Set<number>} */
  const pressed = new Set();
  let active = false,
    externalFull = false,
    pinned = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hideTimer;
  /** @type {AbortController | undefined} */
  let listeners;
  /** @type {ReturnType<typeof bindPlaybackActivity> | undefined} */
  let activity;
  /** @returns {NodeListOf<HTMLDetailsElement>} */
  const openMenus = () => overlay.querySelectorAll('details[data-archive-popover][open]');
  const viewer = externalFullscreen ? undefined : bindFullscreen(workspace, button, fullscreenState);
  const inFullscreen = () => (externalFullscreen ? externalFull : Boolean(viewer?.active));
  const floats = () => externalFullscreen || inFullscreen();
  overlay.id ||= 'archive-overlay-' + crypto.randomUUID();
  trigger.setAttribute('aria-controls', overlay.id);

  /** @param {boolean} open */
  function setTimeline(open) {
    if (lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    workspace.classList.toggle('timeline-open', open);
    trigger.setAttribute('aria-expanded', String(open));
    overlay.inert = floats() && !open;
    if (!open && floats()) {
      menus.close();
      for (const menu of openMenus()) menu.open = false;
    }
    if (floats()) measure();
    onTimelineVisibility?.(active && (!floats() || open));
  }

  function measure() {
    if (lifetime.signal.aborted) return;
    workspace.style.setProperty(
      '--viewer-timeline-height',
      (!workspace.classList.contains('timeline-open') ? 0 : Math.ceil(overlay.getBoundingClientRect().height)) + 'px',
    );
  }
  const resize = new ResizeObserver(measure);

  /** @param {boolean} full */
  function fullscreenState(full) {
    if (lifetime.signal.aborted) return;
    menus.close();
    /** @type {HTMLElement | null} */
    const speeds = transport.querySelector('.recording-speed-menu:popover-open');
    speeds?.hidePopover();
    const focused = transport.contains(document.activeElement)
      ? /** @type {HTMLElement | null} */ (document.activeElement)
      : undefined;
    if (button) {
      button.title = full ? 'צא ממסך מלא' : 'מסך מלא';
      button.setAttribute('aria-label', button.title);
      const sprite = button.querySelector('use');
      // Keep the mounted sprite URL already rendered for this page.
      const iconPath = (sprite?.getAttribute('href') || '/assets/icons.svg').split('#')[0];
      sprite?.setAttribute('href', iconPath + '#' + (full ? 'contract-diagonal' : 'expand-diagonal'));
    }
    if (!externalFullscreen) trigger.hidden = !full;
    pinned = false;
    pressed.clear();
    setTimeline(false);
    if (full || (externalFullscreen && active)) {
      if (transport.parentElement !== workspace) workspace.append(transport);
      measure();
      resize.observe(overlay);
    } else {
      if (transport.parentElement !== transportHome) transportHome?.append(transport);
      resize.disconnect();
      workspace.style.removeProperty('--viewer-timeline-height');
    }
    focused?.focus({ preventScroll: true });
    if (active) activity?.reveal();
    onFullscreenChange?.(full);
  }

  /** @param {EventTarget | null} target */
  const withinTimeline = target =>
    target instanceof Node && (overlay.contains(target) || trigger.contains(target) || transport.contains(target));
  function scheduleHide() {
    if (!active || lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (
        active &&
        !pinned &&
        !pressed.size &&
        !overlay.matches(':hover') &&
        !trigger.matches(':hover') &&
        !transport.matches(':hover') &&
        !transport.querySelector(':popover-open') &&
        !overlay.querySelector(':focus-visible') &&
        !overlay.querySelector('details[data-archive-popover][open]')
      )
        setTimeline(false);
    }, 250);
  }
  for (const area of [trigger, overlay, transport]) {
    listen(area, 'pointerenter', event => {
      if (area !== transport && active && floats() && event.pointerType === 'mouse') setTimeline(true);
    });
    listen(area, 'pointerleave', event => {
      if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
    });
  }
  function toggleTimeline() {
    if (!active || lifetime.signal.aborted) return;
    pinned = !pinned;
    setTimeline(pinned);
  }
  if (!externalFullscreen) listen(trigger, 'click', toggleTimeline);
  listen(
    workspace,
    'pointerdown',
    event => {
      if (!active || !floats()) return;
      const target = /** @type {Node} */ (event.target);
      if (overlay.contains(target) || transport.contains(target)) pressed.add(event.pointerId);
      else if (!withinTimeline(event.target)) {
        pinned = false;
        setTimeline(false);
      }
    },
    { capture: true },
  );
  listen(overlay, 'focusout', event => {
    if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
  });
  listen(workspace, 'keydown', event => {
    if (event.key !== 'Escape' || !active || !withinTimeline(event.target) || transport.querySelector(':popover-open'))
      return;
    const menu = openMenus()[0];
    if (menu) {
      event.preventDefault();
      menus.close();
      menu.open = false;
      menu.querySelector('summary')?.focus({ preventScroll: true });
      return;
    }
    if (!floats() || trigger.getAttribute('aria-expanded') !== 'true') return;
    event.preventDefault();
    pinned = false;
    trigger.focus({ preventScroll: true });
    setTimeline(false);
  });
  if (button && viewer)
    listen(button, 'click', () => {
      if (active) void viewer.toggle();
    });
  if (viewer)
    listen(screen, 'dblclick', event => {
      if (active && !(/** @type {Element} */ (event.target).closest('button'))) {
        event.preventDefault();
        void viewer.toggle();
      }
    });
  function open() {
    if (active || lifetime.signal.aborted) return;
    active = true;
    listeners = new AbortController();
    const { signal } = listeners;
    activity = bindPlaybackActivity(workspace, { className: 'archive-playback-active', signal });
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
      return trigger.getAttribute('aria-expanded') === 'true';
    },
    open,
    revealTimeline() {
      if (active && floats()) setTimeline(true);
    },
    toggleTimeline,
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
      menus.dispose();
    },
    /** @param {number | null} at @param {(at: number) => string} format */
    preview(at, format) {
      if (lifetime.signal.aborted) return;
      delete timePreview.dataset.notice;
      timePreview.hidden = at === null;
      if (at !== null) timePreview.textContent = format(at);
    },
    /** Shows a short notice over the picture until it is cleared or the viewer points at a time.
     * @param {string} text */
    announce(text) {
      if (!text && !('notice' in timePreview.dataset)) return;
      timePreview.dataset.notice = '';
      timePreview.textContent = text;
      timePreview.hidden = !text;
      if (!text) delete timePreview.dataset.notice;
    },
    exitFullscreen() {
      void viewer?.close();
    },
  };
}
