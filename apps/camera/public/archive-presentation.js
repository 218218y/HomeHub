import { bindPlaybackActivity } from './playback-controls.js';

let fullscreenOwner;

// Keep the player in its original DOM tree, including when the browser blocks
// the Fullscreen API (for example in an embedded browser).
export function bindFullscreen(host, button, onChange) {
  let session;

  function activate(current, fallback) {
    if (current.active) return;
    current.active = true;
    current.fallback = fallback;
    host.classList.add('viewer-fullscreen');
    if (fallback) {
      host.classList.add('viewer-fullscreen-fallback');
      document.documentElement.classList.add('viewer-scroll-lock');
      for (let branch = host; branch !== document.body; branch = branch.parentElement) {
        for (const sibling of branch.parentElement.children) {
          if (sibling === branch || sibling.inert) continue;
          sibling.inert = true;
          current.inert.push(sibling);
        }
      }
    }
    onChange(true);
    if (fallback && !host.contains(document.activeElement)) button.focus({ preventScroll: true });
  }

  function reset(current) {
    session = fullscreenOwner = undefined;
    current.listeners.abort();
    for (const sibling of current.inert) sibling.inert = false;
    document.documentElement.classList.remove('viewer-scroll-lock');
    host.classList.remove('viewer-fullscreen', 'viewer-fullscreen-fallback');
    if (current.active) onChange(false);
    if (current.fallback && current.restore && host.isConnected) button.focus({ preventScroll: true });
  }

  async function close(restore = true) {
    const current = session;
    if (!current) return;
    current.closing = true;
    current.restore = restore;
    if (document.fullscreenElement === host) {
      try { await document.exitFullscreen(); }
      catch { current.closing = false; return; }
    }
    if (session === current && !current.pending) reset(current);
  }

  async function toggle() {
    if (session) { await close(); return; }
    if (fullscreenOwner || document.fullscreenElement || !host.isConnected) return;
    const current = session = fullscreenOwner = {
      listeners: new AbortController(), pending: true, restore: true, inert: [],
    };
    const { signal } = current.listeners;
    document.addEventListener('fullscreenchange', () => {
      if (document.fullscreenElement === host) {
        if (!current.closing) activate(current, false);
      } else if (current.active && !current.fallback) {
        reset(current);
      }
    }, { signal });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented || !current.fallback) return;
      event.preventDefault();
      void close();
    }, { signal });
    try {
      if (document.fullscreenEnabled && host.requestFullscreen) await host.requestFullscreen();
    } catch { /* Use the viewport presentation if the native request is denied. */ }
    current.pending = false;
    if (session !== current) return;
    if (current.closing || !host.isConnected) { await close(current.restore); return; }
    activate(current, document.fullscreenElement !== host);
  }

  return { toggle, close, get active() { return Boolean(session?.active); } };
}

// Open menus above the bottom dock, without clipping them to a small camera tile.
// Native top-layer popovers also work when the camera is in native fullscreen.
function archiveMenus(overlay) {
  const lifetime = new AbortController();
  const menus = [...overlay.querySelectorAll('details[data-archive-popover]')];
  let shown, listeners, resize;
  function close() {
    if (!shown) return;
    const { details, content } = shown;
    shown = undefined;
    listeners.abort();
    resize.disconnect();
    if (content.matches(':popover-open')) content.hidePopover();
    details.open = false;
  }
  function position() {
    if (!shown) return;
    const { details, content } = shown;
    const anchor = details.querySelector('summary').getBoundingClientRect();
    const dock = (details.closest('.archive-day-rail') || overlay).getBoundingClientRect();
    if (!anchor.width || !anchor.height) { close(); return; }
    const margin = 8;
    if (content.classList.contains('archive-event-content')) {
      const workspace = overlay.closest('.camera-card, .review-video, .archive-playback');
      const surface = workspace?.querySelector('.archive-screen:not([hidden])') ?? workspace?.querySelector('.tile-screen') ?? workspace;
      const bounds = surface?.getBoundingClientRect();
      if (bounds && bounds.width && bounds.height) {
        const top = Math.max(margin, bounds.top + margin);
        const bottom = Math.min(innerHeight - margin, dock.top - margin, bounds.bottom - margin);
        if (bottom - top >= 100) {
          content.style.maxHeight = (bottom - top) + 'px';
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
    const top = Math.max(margin, Math.min(upward ? dock.top - height - margin : dock.bottom + margin, innerHeight - height - margin));
    content.style.left = left + 'px';
    content.style.top = top + 'px';
  }
  function open(details) {
    if (lifetime.signal.aborted || shown?.details === details) return;
    close();
    const content = details.querySelector(':scope > [popover]');
    if (!content || overlay.inert || overlay.hidden) { details.open = false; return; }
    for (const menu of menus) if (menu !== details) menu.open = false;
    content.showPopover();
    shown = { details, content };
    listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener('pointerdown', event => {
      if (!details.contains(event.target)) close();
    }, { capture: true, signal });
    window.addEventListener('resize', position, { signal });
    window.addEventListener('scroll', position, { capture: true, signal });
    resize = new ResizeObserver(position);
    resize.observe(overlay);
    resize.observe(content);
    resize.observe(details.querySelector('summary'));
    position();
  }
  for (const details of menus) details.addEventListener('toggle', () => {
    if (details.open) open(details);
    else if (shown?.details === details) close();
  }, { signal: lifetime.signal });
  const info = overlay.querySelector('.camera-archive-information');
  const dispose = () => { lifetime.abort(); close(); };
  if (!info) return { close, dispose };
  const summary = info.querySelector('summary');
  const status = overlay.querySelector('.archive-navigation-status');
  const playerStatus = overlay.querySelector('.archive-player-status');
  const alert = overlay.querySelector('.camera-archive-alert');
  const announcement = overlay.querySelector('.camera-archive-announcement');
  const update = () => {
    if (lifetime.signal.aborted) return;
    const message = status.textContent || playerStatus.textContent;
    const label = 'פרטי הקלטות ואפשרויות נוספות';
    summary.title = message ? label + ' · ' + message : label;
    alert.textContent = status.textContent;
    alert.title = status.textContent;
    alert.hidden = !status.hasAttribute('data-important') || !status.textContent;
    if (announcement.textContent !== message) announcement.textContent = message;
  };
  alert.addEventListener('click', () => { info.open = true; summary.focus({ preventScroll: true }); }, { signal: lifetime.signal });
  const observer = new MutationObserver(update);
  observer.observe(status, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['data-important'] });
  observer.observe(playerStatus, { childList: true, characterData: true, subtree: true });
  update();
  return { close, dispose() { dispose(); observer.disconnect(); } };
}

// The timeline is independent of activity on the image or its playback controls.
export function archivePresentation(workspace, { initiallyActive = true, externalFullscreen, onTimelineVisibility } = {}) {
  const lifetime = new AbortController();
  const listen = (target, type, handler, options = {}) => target.addEventListener(type, handler, { ...options, signal: lifetime.signal });
  const screen = workspace.querySelector('.archive-screen');
  const overlay = workspace.querySelector('.archive-overlay');
  const trigger = workspace.querySelector('.archive-timeline-trigger');
  const timePreview = workspace.querySelector('.archive-time-preview');
  const button = screen.querySelector('.archive-fullscreen');
  const transport = overlay.querySelector('.recording-controls');
  const transportHome = transport.parentElement;
  const menus = archiveMenus(overlay);
  const pressed = new Set();
  let active = false, externalFull = false, pinned = false, hideTimer;
  const viewer = externalFullscreen ? undefined : bindFullscreen(workspace, button, fullscreenState);
  const inFullscreen = () => externalFullscreen ? externalFull : viewer.active;
  const floats = () => externalFullscreen || inFullscreen();
  overlay.id ||= 'archive-overlay-' + crypto.randomUUID();
  trigger.setAttribute('aria-controls', overlay.id);

  function setTimeline(open) {
    if (lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    workspace.classList.toggle('timeline-open', open);
    trigger.setAttribute('aria-expanded', String(open));
    overlay.inert = floats() && !open;
    if (!open && floats()) { menus.close(); for (const menu of overlay.querySelectorAll('details[data-archive-popover][open]')) menu.open = false; }
    if (floats()) measure();
    onTimelineVisibility?.(active && (!floats() || open));
  }

  function measure() {
    if (lifetime.signal.aborted) return;
    workspace.style.setProperty('--viewer-timeline-height', (!workspace.classList.contains('timeline-open') ? 0 : Math.ceil(overlay.getBoundingClientRect().height)) + 'px');
  }
  const resize = new ResizeObserver(measure);

  function fullscreenState(full) {
    if (lifetime.signal.aborted) return;
    menus.close();
    transport.querySelector('.recording-speed-menu:popover-open')?.hidePopover();
    const focused = transport.contains(document.activeElement) ? document.activeElement : undefined;
    if (button) {
      button.title = full ? 'צא ממסך מלא' : 'מסך מלא';
      button.setAttribute('aria-label', button.title);
      const sprite = button.querySelector('use');
      // Keep the mounted sprite URL already rendered for this page.
      const iconPath = (sprite.getAttribute('href') || '/assets/icons.svg').split('#')[0];
      sprite.setAttribute('href', iconPath + '#' + (full ? 'contract-diagonal' : 'expand-diagonal'));
    }
    if (!externalFullscreen) trigger.hidden = !full;
    pinned = false;
    pressed.clear();
    setTimeline(false);
    if (full || externalFullscreen && active) {
      if (transport.parentElement !== workspace) workspace.append(transport);
      measure();
      resize.observe(overlay);
    } else {
      if (transport.parentElement !== transportHome) transportHome.append(transport);
      resize.disconnect();
      workspace.style.removeProperty('--viewer-timeline-height');
    }
    focused?.focus({ preventScroll: true });
    if (active) activity?.reveal();
  }

  const withinTimeline = target => target instanceof Node &&
    (overlay.contains(target) || trigger.contains(target) || transport.contains(target));
  function scheduleHide() {
    if (!active || lifetime.signal.aborted) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (active && !pinned && !pressed.size && !overlay.matches(':hover') && !trigger.matches(':hover') && !transport.matches(':hover') &&
          !transport.querySelector(':popover-open') &&
          !overlay.querySelector(':focus-visible') &&
          !overlay.querySelector('details[data-archive-popover][open]')) setTimeline(false);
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
  listen(workspace, 'pointerdown', event => {
    if (!active || !floats()) return;
    if (overlay.contains(event.target) || transport.contains(event.target)) pressed.add(event.pointerId);
    else if (!withinTimeline(event.target)) {
      pinned = false;
      setTimeline(false);
    }
  }, { capture: true });
  listen(overlay, 'focusout', event => {
    if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
  });
  listen(workspace, 'keydown', event => {
    if (event.key !== 'Escape' || !active || !withinTimeline(event.target) || transport.querySelector(':popover-open')) return;
    const menu = overlay.querySelector('details[data-archive-popover][open]');
    if (menu) { event.preventDefault(); menus.close(); menu.open = false; menu.querySelector('summary').focus({ preventScroll: true }); return; }
    if (!floats() || trigger.getAttribute('aria-expanded') !== 'true') return;
    event.preventDefault();
    pinned = false;
    trigger.focus({ preventScroll: true });
    setTimeline(false);
  });
  if (button && viewer) listen(button, 'click', () => { if (active) void viewer.toggle(); });
  if (viewer) listen(screen, 'dblclick', event => {
    if (active && !event.target.closest('button')) { event.preventDefault(); void viewer.toggle(); }
  });
  let listeners, activity;
  function open() {
    if (active || lifetime.signal.aborted) return;
    active = true;
    listeners = new AbortController();
    const { signal } = listeners;
    activity = bindPlaybackActivity(workspace, { className: 'archive-playback-active', signal });
    activity.reveal();
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, event => {
      if (pressed.delete(event.pointerId)) scheduleHide();
    }, { signal });
    window.addEventListener('blur', () => { pressed.clear(); scheduleHide(); }, { signal });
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
    get fullscreen() { return inFullscreen(); },
    get timelineVisible() { return trigger.getAttribute('aria-expanded') === 'true'; },
    open,
    revealTimeline() { if (active && floats()) setTimeline(true); },
    toggleTimeline,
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
    preview(at, format) {
      if (lifetime.signal.aborted) return;
      timePreview.hidden = at === null;
      if (at !== null) timePreview.textContent = format(at);
    },
    exitFullscreen() { void viewer?.close(); },
  };
}
