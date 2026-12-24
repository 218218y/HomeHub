// Chromium/Edge represents a precision-touchpad pinch as Ctrl+wheel with
// pixel deltas. Its logarithmic scale needs a different gain from wheel notches.
/** @param {number} deltaY */
export function wheelZoomFactor(deltaY, deltaMode = 0, ctrlKey = false) {
  const delta = deltaMode ? Math.sign(deltaY) * 80 : Math.max(-160, Math.min(160, deltaY));
  return Math.exp(-delta * (ctrlKey ? 0.01 : 0.003));
}

export const maxVideoZoom = 10;
const interactive =
  'button, input, select, textarea, summary, [popover], .ptz-controls, .tile-quality, .live-recording';

// The presentation owns the gesture policy, independently of media readiness.
// Grid tiles leave all gestures to the browser, including page pinch/pan.
/**
 * @param {HTMLElement} surface
 * @param {HTMLElement} picture
 * @param {() => boolean} ready
 * @param {AbortSignal} [signal]
 */
export function attachZoom(surface, picture, ready, signal) {
  /** @type {Map<number, {clientX: number, clientY: number}>} */
  const pointers = new Map();
  const resetButton = document.createElement('button');
  resetButton.type = 'button';
  resetButton.className = 'zoom-reset';
  resetButton.hidden = true;
  surface.append(resetButton);
  surface.setAttribute('data-video-zoom-surface', '');
  picture.setAttribute('data-video-zoom-picture', '');
  // Translation is expressed as a fraction of the unscaled picture size.
  // The selected point survives viewport changes, including a temporarily
  // zero-sized/hidden player. CSS resolves the percentages against the unscaled picture.
  let scale = 1,
    x = 0,
    y = 0,
    enabled = false;
  /** @type {'page' | 'focus' | 'fullscreen'} */
  let mode = 'page';
  /** @type {number | undefined} */
  let frame;
  /** @type {{left: number, top: number, width: number, height: number} | undefined} */
  let bounds;
  /** @type {{width: number, height: number} | undefined} */
  let size;
  let paintedScale = 1,
    paintedX = 0,
    paintedY = 0;
  const viewport = window.visualViewport;
  /**
   * @template {keyof HTMLElementEventMap} T
   * @param {HTMLElement | Window | VisualViewport} target
   * @param {T} type
   * @param {(event: HTMLElementEventMap[T]) => void} handler
   * @param {AddEventListenerOptions} [options]
   */
  const listen = (target, type, handler, options = {}) =>
    /** @type {HTMLElement} */ (target).addEventListener(type, handler, { ...options, ...(signal && { signal }) });

  function dimensions() {
    if (size) return size;
    const width = surface.clientWidth,
      height = surface.clientHeight;
    if (width && height) size = { width, height };
    return size;
  }
  function geometry() {
    if (bounds) return bounds;
    const box = surface.getBoundingClientRect();
    // Picture layers fill the surface's inner box (exclude the archive border).
    size = undefined;
    const inner = dimensions();
    if (!inner || !box.width || !box.height) return;
    bounds = { left: box.left + surface.clientLeft, top: box.top + surface.clientTop, ...inner };
    // One measurement per input frame. Layout changes alone never repaint or
    // mutate the zoom state, and no layout reads are needed during painting.
    schedule();
    return bounds;
  }
  function clamp() {
    const limit = (scale - 1) / 2;
    x = Math.min(limit, Math.max(-limit, x));
    y = Math.min(limit, Math.max(-limit, y));
  }
  function paint() {
    frame = bounds = undefined;
    if (scale !== paintedScale || x !== paintedX || y !== paintedY) {
      picture.style.transform = scale === 1 ? '' : `translate(${x * 100}%, ${y * 100}%) scale(${scale})`;
    }
    if (scale !== paintedScale || !resetButton.textContent) {
      const label = Math.round(scale * 100) + '%';
      if (resetButton.textContent !== label) {
        resetButton.textContent = label;
        resetButton.setAttribute('aria-label', 'איפוס זום, ' + label);
      }
    }
    if (paintedScale > 1 !== scale > 1) {
      resetButton.hidden = scale === 1;
      surface.classList.toggle('is-zoomed', scale > 1);
    }
    paintedScale = scale;
    paintedX = x;
    paintedY = y;
  }
  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(paint);
  }
  function invalidateOrigin() {
    bounds = undefined;
  }
  function invalidate() {
    bounds = size = undefined;
  }
  // Keep the ordinary overflow:hidden video path, but never let focus or
  // browser scroll anchoring become a second, independent pan mechanism.
  function restoreOrigin() {
    if (surface.scrollLeft || surface.scrollTop) {
      surface.scrollLeft = 0;
      surface.scrollTop = 0;
      invalidateOrigin();
    }
  }
  function reset() {
    for (const id of pointers.keys()) if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id);
    pointers.clear();
    if (frame !== undefined) cancelAnimationFrame(frame);
    scale = 1;
    x = y = 0;
    invalidate();
    paint();
    restoreOrigin();
  }
  function syncMode() {
    const next = mode === 'fullscreen' || (mode === 'focus' && (viewport?.scale ?? 1) <= 1.001);
    if (next === enabled) return;
    enabled = next;
    surface.classList.toggle('zoom-enabled', enabled);
    if (!enabled) {
      observer.disconnect();
      reset();
    } else {
      restoreOrigin();
      observer.observe(surface);
      invalidate();
    }
  }
  /** @param {'page' | 'focus' | 'fullscreen'} next */
  function setMode(next) {
    if (signal?.aborted || mode === next) return;
    mode = next;
    invalidate();
    syncMode();
  }
  /** @param {number} factor @param {{clientX: number, clientY: number}} at */
  function zoomBy(factor, at, dx = 0, dy = 0) {
    const next = Math.max(1, Math.min(maxVideoZoom, scale * factor));
    // At the zoom limit, stationary wheel/pinch events are pure no-ops.
    if (next === scale && !dx && !dy) return;
    if (next === 1) {
      if (scale === 1) return;
      scale = 1;
      x = y = 0;
      schedule();
      return;
    }
    const box = geometry();
    if (!box) return;
    const cx = (at.clientX - box.left) / box.width - 0.5;
    const cy = (at.clientY - box.top) / box.height - 0.5;
    x = cx - ((cx - x) * next) / scale + dx / box.width;
    y = cy - ((cy - y) * next) / scale + dy / box.height;
    scale = next;
    clamp();
  }
  function gesture() {
    const [a, b] = pointers.values();
    if (!a) return;
    if (!b) return { clientX: a.clientX, clientY: a.clientY, distance: 0 };
    return {
      clientX: (a.clientX + b.clientX) / 2,
      clientY: (a.clientY + b.clientY) / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }
  // An embedded archive is nested in the live surface. Only its own player
  // may consume gestures; never zoom both layers from the same event.
  /** @param {Event} event */
  const owns = event => {
    const target = /** @type {Element} */ (event.target);
    return target.closest('[data-video-zoom-surface]') === surface && !target.closest(interactive);
  };
  listen(
    surface,
    'wheel',
    event => {
      if (!enabled || !ready() || !event.deltaY || !owns(event) || (scale === 1 && event.deltaY > 0 && !event.ctrlKey))
        return;
      if (!event.cancelable) return;
      event.preventDefault();
      zoomBy(wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey), event);
    },
    { passive: false },
  );
  listen(surface, 'pointerdown', event => {
    if (
      !enabled ||
      !ready() ||
      !owns(event) ||
      pointers.size >= 2 ||
      (event.pointerType === 'mouse' && (event.button !== 0 || scale === 1))
    )
      return;
    if (!pointers.size) invalidate();
    pointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    surface.setPointerCapture(event.pointerId);
  });
  listen(surface, 'pointermove', event => {
    if (!pointers.has(event.pointerId) || !enabled) return;
    const before = gesture();
    pointers.set(event.pointerId, { clientX: event.clientX, clientY: event.clientY });
    // Keep the gesture baseline current during buffering/reconnection; do not
    // apply accumulated movement when video becomes ready again.
    if (!ready()) return;
    const after = gesture();
    if (!before || !after) return;
    if (before.distance > 0 && after.distance > 0) {
      zoomBy(after.distance / before.distance, before, after.clientX - before.clientX, after.clientY - before.clientY);
    } else if (scale > 1) {
      const dx = after.clientX - before.clientX,
        dy = after.clientY - before.clientY;
      if (!dx && !dy) return;
      // A drag only needs the inner size, not the viewport origin. Reuse the
      // size across frames until ResizeObserver invalidates it.
      const box = dimensions();
      if (!box) return;
      const oldX = x,
        oldY = y;
      x += dx / box.width;
      y += dy / box.height;
      clamp();
      if (x !== oldX || y !== oldY) schedule();
    }
  });
  for (const name of /** @type {const} */ (['pointerup', 'pointercancel', 'lostpointercapture'])) {
    listen(surface, name, event => pointers.delete(event.pointerId));
  }
  listen(resetButton, 'click', reset);
  listen(resetButton, 'dblclick', event => event.stopPropagation());
  const observer = new ResizeObserver(invalidate);
  listen(
    surface,
    'scroll',
    () => {
      if (enabled) restoreOrigin();
    },
    { passive: true },
  );
  listen(window, 'scroll', invalidateOrigin, { capture: true, passive: true });
  listen(window, 'resize', invalidate, { passive: true });
  if (viewport) {
    listen(viewport, 'resize', () => {
      syncMode();
      invalidate();
    });
    listen(viewport, 'scroll', invalidateOrigin, { passive: true });
  }
  signal?.addEventListener(
    'abort',
    () => {
      observer.disconnect();
      enabled = false;
      surface.classList.remove('zoom-enabled');
      surface.removeAttribute('data-video-zoom-surface');
      picture.removeAttribute('data-video-zoom-picture');
      reset();
      resetButton.remove();
    },
    { once: true },
  );
  return { reset, setMode };
}
