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

// The timeline is independent of activity on the image or its playback controls.
export function archivePresentation(workspace, { initiallyActive = true, externalFullscreen, onTimelineVisibility } = {}) {
  const screen = workspace.querySelector('.archive-screen');
  const overlay = workspace.querySelector('.archive-overlay');
  const trigger = workspace.querySelector('.archive-timeline-trigger');
  const timePreview = workspace.querySelector('.archive-time-preview');
  const alternateTrigger = externalFullscreen && workspace.querySelector('[data-action="archive"]');
  const button = screen.querySelector('.archive-fullscreen');
  const transport = overlay.querySelector('.recording-controls');
  const transportHome = transport.parentElement;
  const pressed = new Set();
  let active = false, externalFull = false, pinned = false, hideTimer;
  const viewer = externalFullscreen ? undefined : bindFullscreen(workspace, button, fullscreenState);
  const inFullscreen = () => externalFullscreen ? externalFull : viewer.active;
  const floats = () => externalFullscreen || inFullscreen();
  overlay.id ||= 'archive-overlay-' + crypto.randomUUID();
  trigger.setAttribute('aria-controls', overlay.id);

  function setTimeline(open) {
    clearTimeout(hideTimer);
    workspace.classList.toggle('timeline-open', open);
    trigger.setAttribute('aria-expanded', String(open));
    if (alternateTrigger) alternateTrigger.setAttribute('aria-expanded', String(open));
    overlay.inert = floats() && !open;
    onTimelineVisibility?.(active && (!floats() || open));
  }

  function measure() {
    workspace.style.setProperty('--viewer-timeline-height', Math.ceil(overlay.getBoundingClientRect().height) + 'px');
  }
  const resize = new ResizeObserver(measure);

  function fullscreenState(full) {
    transport.querySelector('.recording-speed-menu:popover-open')?.hidePopover();
    const focused = transport.contains(document.activeElement) ? document.activeElement : undefined;
    if (button) {
      button.title = full ? 'צא ממסך מלא' : 'מסך מלא';
      button.setAttribute('aria-label', button.title);
      button.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (full ? 'contract-diagonal' : 'expand-diagonal'));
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
  }

  const withinTimeline = target => target instanceof Node &&
    (overlay.contains(target) || trigger.contains(target) || transport.contains(target));
  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!pinned && !pressed.size && !overlay.matches(':hover') && !trigger.matches(':hover') && !transport.matches(':hover') &&
          !transport.querySelector(':popover-open') &&
          !overlay.querySelector(':focus-visible')) setTimeline(false);
    }, 250);
  }
  for (const area of [trigger, overlay, transport]) {
    area.addEventListener('pointerenter', event => {
      if (area !== transport && active && floats() && event.pointerType === 'mouse') setTimeline(true);
    });
    area.addEventListener('pointerleave', event => {
      if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
    });
  }
  function toggleTimeline() {
    pinned = !pinned;
    setTimeline(pinned);
  }
  if (!externalFullscreen) trigger.addEventListener('click', toggleTimeline);
  workspace.addEventListener('pointerdown', event => {
    if (!active || !floats()) return;
    if (overlay.contains(event.target) || transport.contains(event.target)) pressed.add(event.pointerId);
    else if (!withinTimeline(event.target) && !alternateTrigger?.contains(event.target)) {
      pinned = false;
      setTimeline(false);
    }
  }, true);
  overlay.addEventListener('focusout', event => {
    if (active && floats() && !withinTimeline(event.relatedTarget)) scheduleHide();
  });
  workspace.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !active || !floats() || !withinTimeline(event.target) ||
        trigger.getAttribute('aria-expanded') !== 'true' || transport.querySelector(':popover-open')) return;
    event.preventDefault();
    pinned = false;
    trigger.focus({ preventScroll: true });
    setTimeline(false);
  });
  button?.addEventListener('click', () => { if (active) void viewer.toggle(); });
  if (viewer) screen.addEventListener('dblclick', event => {
    if (active && !event.target.closest('button')) { event.preventDefault(); void viewer.toggle(); }
  });
  let listeners;
  function open() {
    if (active) return;
    active = true;
    listeners = new AbortController();
    const { signal } = listeners;
    for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, event => {
      if (pressed.delete(event.pointerId)) scheduleHide();
    }, { signal });
    window.addEventListener('blur', () => { pressed.clear(); scheduleHide(); }, { signal });
    fullscreenState(inFullscreen());
  }
  if (initiallyActive) open();

  return {
    get fullscreen() { return inFullscreen(); },
    get timelineVisible() { return trigger.getAttribute('aria-expanded') === 'true'; },
    open,
    revealTimeline() { if (active && floats()) setTimeline(true); },
    toggleTimeline,
    setFullscreen(full) {
      if (!externalFullscreen || externalFull === full) return;
      externalFull = full;
      if (active) fullscreenState(full);
    },
    close() {
      active = false;
      externalFull = false;
      listeners?.abort();
      fullscreenState(false);
      void viewer?.close(false);
    },
    preview(at, format) {
      timePreview.hidden = at === null;
      if (at !== null) timePreview.textContent = format(at);
    },
    exitFullscreen() { void viewer?.close(); },
  };
}
