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

/** @typedef {{width: number, height: number}} Size */
/**
 * How much the picture is enlarged, and how far it is moved as a fraction of its surface.
 * @typedef {{scale: number, x: number, y: number}} View
 */

// How long the picture takes to cover about two thirds of what is left to the chosen enlargement.
const approachMs = 65;

/**
 * The next step from the shown view to the chosen one. The scale changes by equal ratios, and the place in proportion
 * to it, so the point under the pointer stays under it all the way.
 * @param {View} view @param {View} goal @param {number} elapsed @returns {View}
 */
export function approachView(view, goal, elapsed) {
  const left = Math.log(goal.scale / view.scale) * Math.exp(-elapsed / approachMs);
  if (Math.abs(left) < 0.003) return { ...goal };
  const scale = goal.scale / Math.exp(left);
  const share = (scale - view.scale) / (goal.scale - view.scale);
  return { scale, x: view.x + (goal.x - view.x) * share, y: view.y + (goal.y - view.y) * share };
}

/**
 * Which part of the video the surface shows, and where that part stands on it. The video lies inside the surface as
 * with `object-fit: contain`, and is enlarged around the middle.
 * @param {Size} surface @param {Size} video @param {View} view
 */
export function visiblePart(surface, video, { scale, x, y }) {
  const fit = Math.min(surface.width / video.width, surface.height / video.height) * scale;
  /** @param {number} length @param {number} media @param {number} offset */
  const along = (length, media, offset) => {
    const start = length * (0.5 + offset) - (media * fit) / 2;
    const from = Math.max(0, start),
      to = Math.max(from, Math.min(length, start + media * fit));
    return { at: from, length: to - from, source: (from - start) / fit, sourceLength: (to - from) / fit };
  };
  return { across: along(surface.width, video.width, x), down: along(surface.height, video.height, y) };
}

/**
 * Draws the enlarged part of the video over the picture, one frame after the other. Enlarging the video element itself
 * looks the same, but its cost grows with the zoom: at 1000% on a full screen it took all of the graphics processor and
 * lost every third frame. Drawing only what is seen costs the same at every zoom. Measured in VERIFICATION.md.
 * @param {HTMLElement} picture The video, or the layer that holds it.
 * @param {() => Size | undefined} surface
 * @param {() => View} view
 */
function enlargedPicture(picture, surface, view) {
  const canvas = document.createElement('canvas');
  canvas.className = 'enlarged-picture';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.hidden = true;
  picture.after(canvas);
  const context = canvas.getContext('2d', { alpha: false });
  /** @type {HTMLVideoElement | undefined} */
  let followed;

  const source = () => (picture instanceof HTMLVideoElement ? picture : picture.querySelector('video'));

  /** @param {HTMLVideoElement} video */
  function draw(video) {
    const area = surface();
    if (!context || !area || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(area.width * ratio),
      height = Math.round(area.height * ratio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const { across, down } = visiblePart(area, { width: video.videoWidth, height: video.videoHeight }, view());
    if (across.length < area.width || down.length < area.height) context.clearRect(0, 0, width, height);
    context.drawImage(
      video,
      across.source,
      down.source,
      across.sourceLength,
      down.sourceLength,
      across.at * ratio,
      down.at * ratio,
      across.length * ratio,
      down.length * ratio,
    );
    canvas.hidden = false;
  }

  /** @param {HTMLVideoElement} video */
  function follow(video) {
    followed = video;
    const next = () => {
      if (followed !== video) return;
      draw(video);
      wait();
    };
    const wait = () =>
      typeof video.requestVideoFrameCallback === 'function'
        ? video.requestVideoFrameCallback(next)
        : requestAnimationFrame(next);
    wait();
  }

  function release() {
    canvas.hidden = true;
  }
  return {
    /** Shows the picture as it is enlarged now, and every frame of it that follows. */
    show() {
      const video = source();
      if (!video) return;
      if (video !== followed) follow(video);
      draw(video);
    },
    release,
    end() {
      followed = undefined;
      release();
    },
    remove() {
      followed = undefined;
      canvas.remove();
    },
  };
}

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
  // Translation is expressed as a fraction of the unscaled picture size.
  // The selected point survives viewport changes, including a temporarily
  // zero-sized/hidden player.
  // `view` is what the screen shows. A turn of the wheel moves `goal`, and the view glides to it.
  /** @type {View} */
  let view = { scale: 1, x: 0, y: 0 };
  /** @type {View} */
  let goal = { ...view };
  /** @type {number | undefined} */
  let movedAt;
  let enabled = false;
  /** @type {'page' | 'focus' | 'fullscreen'} */
  let mode = 'page';
  /** @type {number | undefined} */
  let frame;
  /** @type {{left: number, top: number, width: number, height: number} | undefined} */
  let bounds;
  /** @type {Size | undefined} */
  let size;
  let paintedScale = 1;
  const enlarged = enlargedPicture(picture, dimensions, () => view);
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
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
    // One measurement per input frame. Layout changes alone never mutate the zoom state.
    schedule();
    return bounds;
  }
  /** @param {View} state */
  function clamp(state) {
    const limit = (state.scale - 1) / 2;
    state.x = Math.min(limit, Math.max(-limit, state.x));
    state.y = Math.min(limit, Math.max(-limit, state.y));
  }
  const gliding = () => view.scale !== goal.scale;
  /** The picture stands where it is shown now, or at once where it was going. @param {View} at */
  function settle(at) {
    view = { ...at };
    goal = { ...at };
    movedAt = undefined;
  }
  function paint(now = performance.now()) {
    frame = bounds = undefined;
    if (gliding()) {
      view = approachView(view, goal, movedAt === undefined ? 16 : now - movedAt);
      movedAt = gliding() ? now : undefined;
    }
    const { scale } = view;
    if (scale > 1) enlarged.show();
    else if (paintedScale > 1) enlarged.end();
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
    if (gliding()) schedule();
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
  // The enlarged part is drawn for the size of the surface.
  function resized() {
    invalidate();
    if (view.scale > 1) schedule();
  }
  // Never let focus or browser scroll anchoring become a second, independent pan mechanism.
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
    settle({ scale: 1, x: 0, y: 0 });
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
  function glide() {
    if (calm.matches) settle(goal);
    schedule();
  }
  /** Fingers hold the picture, so it follows them at once; otherwise it glides. @param {number} factor @param {{clientX: number, clientY: number}} at @param {{x: number, y: number}} [held] */
  function zoomBy(factor, at, held) {
    const { scale } = goal;
    const next = Math.max(1, Math.min(maxVideoZoom, scale * factor));
    // At the zoom limit, stationary wheel/pinch events are pure no-ops.
    if (next === scale && !held?.x && !held?.y) return;
    if (next === 1) goal = { scale: 1, x: 0, y: 0 };
    else {
      const box = geometry();
      if (!box) return;
      const cx = (at.clientX - box.left) / box.width - 0.5;
      const cy = (at.clientY - box.top) / box.height - 0.5;
      goal = {
        scale: next,
        x: cx - ((cx - goal.x) * next) / scale + (held?.x ?? 0) / box.width,
        y: cy - ((cy - goal.y) * next) / scale + (held?.y ?? 0) / box.height,
      };
      clamp(goal);
    }
    if (held) settle(goal);
    glide();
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
      if (
        !enabled ||
        !ready() ||
        !event.deltaY ||
        !owns(event) ||
        (goal.scale === 1 && event.deltaY > 0 && !event.ctrlKey)
      )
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
      (event.pointerType === 'mouse' && (event.button !== 0 || view.scale === 1))
    )
      return;
    if (!pointers.size) invalidate();
    // A hand on the picture stops it where it is.
    settle(view);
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
      zoomBy(after.distance / before.distance, before, {
        x: after.clientX - before.clientX,
        y: after.clientY - before.clientY,
      });
    } else if (view.scale > 1) {
      const dx = after.clientX - before.clientX,
        dy = after.clientY - before.clientY;
      if (!dx && !dy) return;
      // A drag only needs the inner size, not the viewport origin. Reuse the
      // size across frames until ResizeObserver invalidates it.
      const box = dimensions();
      if (!box) return;
      for (const state of [view, goal]) {
        state.x += dx / box.width;
        state.y += dy / box.height;
        clamp(state);
      }
      schedule();
    }
  });
  for (const name of /** @type {const} */ (['pointerup', 'pointercancel', 'lostpointercapture'])) {
    listen(surface, name, event => pointers.delete(event.pointerId));
  }
  listen(resetButton, 'click', () => {
    goal = { scale: 1, x: 0, y: 0 };
    glide();
  });
  listen(resetButton, 'dblclick', event => event.stopPropagation());
  const observer = new ResizeObserver(resized);
  // Another player opened in the same place. Events of a media element do not bubble.
  listen(
    surface,
    'loadeddata',
    () => {
      if (view.scale > 1) schedule();
    },
    { capture: true },
  );
  listen(
    surface,
    'scroll',
    () => {
      if (enabled) restoreOrigin();
    },
    { passive: true },
  );
  listen(window, 'scroll', invalidateOrigin, { capture: true, passive: true });
  listen(window, 'resize', resized, { passive: true });
  if (viewport) {
    listen(viewport, 'resize', () => {
      syncMode();
      resized();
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
      reset();
      resetButton.remove();
      enlarged.remove();
    },
    { once: true },
  );
  /** `release`: no picture stands on the surface until another one is shown there. */
  return { reset, setMode, release: enlarged.release };
}
