// Chromium/Edge represents a precision-touchpad pinch as Ctrl+wheel with
// pixel deltas. Its logarithmic scale needs a different gain from wheel notches.
export function wheelZoomFactor(deltaY, deltaMode = 0, ctrlKey = false) {
  const delta = deltaMode ? Math.sign(deltaY) * 80 : Math.max(-160, Math.min(160, deltaY));
  return Math.exp(-delta * (ctrlKey ? 0.01 : 0.003));
}

export const maxVideoZoom = 10;
const interactive = 'button, input, select, textarea, summary, [popover], .ptz-controls, .tile-quality, .live-recording';

// The presentation owns the gesture policy, independently of media readiness.
// Grid tiles leave all gestures to the browser, including page pinch/pan.
/**
 * @param {HTMLElement} surface
 * @param {HTMLElement} picture
 * @param {() => boolean} ready
 * @param {AbortSignal} [signal]
 */
export function attachZoom(surface, picture, ready, signal) {
  const pointers = new Map();
  const resetButton = document.createElement('button');
  resetButton.type = 'button';
  resetButton.className = 'zoom-reset';
  resetButton.hidden = true;
  surface.append(resetButton);
  surface.setAttribute('data-video-zoom-surface', '');
  picture.setAttribute('data-video-zoom-picture', '');
  let scale = 1, x = 0, y = 0, mode = 'page', enabled = false;
  let frame, bounds, paintedScale = 1;
  const viewport = window.visualViewport;
  const listen = (target, type, handler, options = {}) => target.addEventListener(type, handler, { ...options, signal });

  function geometry() { return bounds ??= surface.getBoundingClientRect(); }
  function clamp(box) {
    const limitX = (scale - 1) * box.width / 2;
    const limitY = (scale - 1) * box.height / 2;
    x = Math.min(limitX, Math.max(-limitX, x));
    y = Math.min(limitY, Math.max(-limitY, y));
  }
  function paint() {
    frame = undefined;
    if (scale > 1) clamp(geometry());
    bounds = undefined;
    picture.style.transform = scale === 1 ? '' : `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
    const label = Math.round(scale * 100) + '%';
    if (resetButton.textContent !== label) {
      resetButton.textContent = label;
      resetButton.setAttribute('aria-label', 'איפוס זום, ' + label);
    }
    if ((paintedScale > 1) !== (scale > 1)) {
      resetButton.hidden = scale === 1;
      surface.classList.toggle('is-zoomed', scale > 1);
    }
    paintedScale = scale;
  }
  function schedule() { if (frame === undefined) frame = requestAnimationFrame(paint); }
  function invalidate() {
    if (!enabled) return;
    bounds = undefined;
    if (scale > 1) schedule();
  }
  function reset() {
    for (const id of pointers.keys()) if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id);
    pointers.clear();
    if (frame !== undefined) cancelAnimationFrame(frame);
    scale = 1; x = y = 0; bounds = undefined;
    paint();
  }
  function syncMode() {
    const next = mode === 'fullscreen' || (mode === 'focus' && !(viewport?.scale > 1.001));
    if (next === enabled) return;
    enabled = next;
    surface.classList.toggle('zoom-enabled', enabled);
    if (!enabled) { observer.disconnect(); reset(); }
    else { observer.observe(surface); invalidate(); }
  }
  /** @param {'page' | 'focus' | 'fullscreen'} next */
  function setMode(next) {
    if (signal?.aborted || mode === next) return;
    mode = next;
    invalidate();
    syncMode();
  }
  function zoomBy(factor, at, dx = 0, dy = 0) {
    const next = Math.max(1, Math.min(maxVideoZoom, scale * factor));
    const box = geometry();
    const cx = at.clientX - box.left - box.width / 2;
    const cy = at.clientY - box.top - box.height / 2;
    x = cx - (cx - x) * next / scale + dx;
    y = cy - (cy - y) * next / scale + dy;
    scale = next;
    clamp(box);
    schedule();
  }
  function gesture() {
    const [a, b] = pointers.values();
    if (!a) return;
    if (!b) return { clientX: a.clientX, clientY: a.clientY };
    return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
  }
  // An embedded archive is nested in the live surface. Only its own player
  // may consume gestures; never zoom both layers from the same event.
  const owns = event => event.target.closest('[data-video-zoom-surface]') === surface && !event.target.closest(interactive);
  listen(surface, 'wheel', event => {
    if (!enabled || !ready() || !event.deltaY || !owns(event) || (scale === 1 && event.deltaY > 0 && !event.ctrlKey)) return;
    if (!event.cancelable) return;
    event.preventDefault();
    zoomBy(wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey), event);
  }, { passive: false });
  listen(surface, 'pointerdown', event => {
    if (!enabled || !ready() || !owns(event) || pointers.size >= 2 ||
        (event.pointerType === 'mouse' && (event.button !== 0 || scale === 1))) return;
    pointers.set(event.pointerId, event);
    surface.setPointerCapture(event.pointerId);
  });
  listen(surface, 'pointermove', event => {
    if (!pointers.has(event.pointerId) || !enabled || !ready()) return;
    const before = gesture();
    pointers.set(event.pointerId, event);
    const after = gesture();
    if (before.distance > 0 && after.distance > 0) {
      zoomBy(after.distance / before.distance, before, after.clientX - before.clientX, after.clientY - before.clientY);
    } else if (scale > 1) {
      x += after.clientX - before.clientX;
      y += after.clientY - before.clientY;
      clamp(geometry());
      schedule();
    }
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    listen(surface, name, event => pointers.delete(event.pointerId));
  }
  listen(resetButton, 'click', reset);
  listen(resetButton, 'dblclick', event => event.stopPropagation());
  const observer = new ResizeObserver(invalidate);
  listen(window, 'scroll', invalidate, { capture: true, passive: true });
  if (viewport) {
    listen(viewport, 'resize', () => { syncMode(); invalidate(); });
    listen(viewport, 'scroll', invalidate, { passive: true });
  }
  signal?.addEventListener('abort', () => {
    observer.disconnect();
    enabled = false;
    surface.classList.remove('zoom-enabled');
    surface.removeAttribute('data-video-zoom-surface');
    picture.removeAttribute('data-video-zoom-picture');
    reset();
    resetButton.remove();
  }, { once: true });
  return { reset, setMode };
}
