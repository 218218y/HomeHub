// @ts-check
const holdMs = 380;
const moveTolerance = 9;
const interactive = 'button, input, select, textarea, summary, a, [contenteditable], [data-no-reorder]';

/**
 * @typedef {{
 *   cardSelector: string,
 *   enabled: (card: HTMLElement, origin: Element) => boolean,
 *   floatingPreview: (card: HTMLElement) => {
 *     preview: HTMLElement, bounds: DOMRect, targetIndicator?: HTMLElement | undefined,
 *   },
 *   commit: (order: string[], id: string, grouped: boolean) => void,
 *   sameGroup?: ((card: HTMLElement, target: HTMLElement) => boolean) | undefined,
 * } & (
 *   | {deferPreview: true, previewOrder?: never, restore?: never}
 *   | {deferPreview?: false, previewOrder: (order: string[], grouped: boolean) => void, restore: () => void}
 * )} ReorderOptions A deferred preview changes the order only when the card is dropped.
 */
/**
 * @typedef {{
 *   pointer: number, card: HTMLElement, x: number, y: number, listeners: AbortController, grouped: boolean,
 *   timer?: ReturnType<typeof setTimeout>, frame?: number | undefined,
 *   start?: string[], order?: string[] | undefined, target?: HTMLElement | undefined,
 *   preview?: HTMLElement, targetIndicator?: HTMLElement | undefined, dx?: number, dy?: number,
 *   hitX?: number, hitY?: number, hitScroll?: number,
 * }} Gesture The fields after the timer exist once the card is held.
 */

const idOf = (/** @type {HTMLElement} */ card) => card.dataset.id ?? '';

/** @param {HTMLElement} grid @param {ReorderOptions} options */
export function bindPointerReorder(
  grid,
  {
    cardSelector,
    enabled,
    floatingPreview,
    previewOrder,
    commit,
    restore,
    sameGroup = () => true,
    deferPreview = false,
  },
) {
  const bindings = new AbortController();
  const options = { signal: bindings.signal };
  /** @type {Gesture | undefined} */
  let gesture;
  let suppressUntil = 0;

  function finish(save = false) {
    const current = gesture;
    if (!current) return;
    gesture = undefined;
    clearTimeout(current.timer);
    cancelAnimationFrame(current.frame ?? 0);
    current.listeners.abort();
    if (!current.preview) return;
    if (grid.hasPointerCapture(current.pointer)) grid.releasePointerCapture(current.pointer);
    current.preview.remove();
    current.targetIndicator?.remove();
    current.card.classList.remove('dragging');
    grid.classList.remove('is-dragging');
    suppressUntil = performance.now() + 400;
    current.target?.classList.remove('reorder-target');
    if (save && current.order) commit(current.order, idOf(current.card), current.grouped);
    else if (!deferPreview) restore?.();
  }

  /** @param {number} x @param {number} y */
  function inside(x, y) {
    const bounds = grid.getBoundingClientRect();
    return (
      x >= bounds.left &&
      x <= bounds.right &&
      y >= bounds.top &&
      y <= bounds.bottom &&
      x >= 0 &&
      x < innerWidth &&
      y >= 0 &&
      y < innerHeight
    );
  }

  /** @param {Gesture} current @param {HTMLElement} target */
  function proposal(current, target) {
    const id = idOf(current.card);
    const start = current.start ?? [];
    const ids = deferPreview ? start : (current.order ?? start);
    const next = ids.filter(other => other !== id);
    next.splice(ids.indexOf(idOf(target)), 0, id);
    const changed = next.some((other, index) => other !== start[index]);
    const grouped = !changed || ((deferPreview || current.grouped) && sameGroup(current.card, target));
    current.order = changed ? next : undefined;
    current.grouped = grouped;
    if (!deferPreview) previewOrder?.(next, grouped);
  }

  // Mixed-size grids must not change their own hit-test geometry mid-gesture.
  // A target is armed only inside its inset rectangle. Once armed, it remains
  // valid to its edge; gaps and another tile's edge never arm a new target.
  /** @param {Gesture} current @param {HTMLElement | undefined} target @param {number} x @param {number} y */
  function deferredTarget(current, target, x, y) {
    if (target) {
      const bounds = target.getBoundingClientRect();
      const insetX = target === current.target ? 0 : Math.min(24, bounds.width * 0.12);
      const insetY = target === current.target ? 0 : Math.min(24, bounds.height * 0.12);
      if (
        x < bounds.left + insetX ||
        x > bounds.right - insetX ||
        y < bounds.top + insetY ||
        y > bounds.bottom - insetY
      )
        target = undefined;
    }
    if (target === current.target) return;
    current.target?.classList.remove('reorder-target');
    current.target = target;
    current.order = undefined;
    current.grouped = true;
    if (target) {
      target.classList.add('reorder-target');
      proposal(current, target);
    }
  }

  // Optional feedback lives outside the grid, so it never affects placement
  // or hit testing. Synchronize it with the very same armed target as commit.
  /** @param {Gesture} current */
  function paintTargetIndicator(current) {
    const indicator = current.targetIndicator;
    if (!indicator) return;
    const target = current.target;
    indicator.hidden = !target;
    if (!target) return;
    const { left, top, width, height } = target.getBoundingClientRect();
    indicator.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    indicator.style.width = `${width}px`;
    indicator.style.height = `${height}px`;
  }

  /** @param {Gesture} current */
  function paint(current, autoScroll = true) {
    current.frame = undefined;
    const { x, y, card, preview, dx = 0, dy = 0 } = current;
    if (!preview) return;
    const scroll = document.scrollingElement ?? document.documentElement;
    const gridBounds = grid.getBoundingClientRect();
    preview.style.transform = `translate3d(${x - dx}px, ${y - dy}px, 0)`;
    // Layout changes can put another tile under a stationary pointer. Keep the
    // visible proposal until the pointer or the scroll position actually moves.
    if (inside(x, y) && (x !== current.hitX || y !== current.hitY || scroll.scrollTop !== current.hitScroll)) {
      Object.assign(current, { hitX: x, hitY: y, hitScroll: scroll.scrollTop });
      const hit = /** @type {HTMLElement | null | undefined} */ (
        document.elementFromPoint(x, y)?.closest(cardSelector)
      );
      const target = hit?.parentElement === grid && !hit.hidden && hit !== card ? hit : undefined;
      if (deferPreview) deferredTarget(current, target, x, y);
      else if (target) proposal(current, target);
    } else if (deferPreview && !inside(x, y)) deferredTarget(current, undefined, x, y);
    paintTargetIndicator(current);
    if (!autoScroll) return;
    const edge = 64;
    if (x >= gridBounds.left && x <= gridBounds.right && y >= 0 && y < innerHeight) {
      const speed = y < edge ? (y - edge) / 4 : y > innerHeight - edge ? (y - innerHeight + edge) / 4 : 0;
      if ((speed < 0 && scroll.scrollTop > 0) || (speed > 0 && scroll.scrollTop + innerHeight < scroll.scrollHeight)) {
        window.scrollBy({ top: speed, behavior: 'instant' });
        schedule(current);
      }
    }
  }

  /** @param {Gesture} current */
  function schedule(current) {
    current.frame ??= requestAnimationFrame(() => paint(current));
  }

  grid.addEventListener(
    'pointerdown',
    event => {
      if (gesture) {
        if (event.pointerId !== gesture.pointer) finish();
        return;
      }
      suppressUntil = 0;
      if (!event.isPrimary || event.button !== 0) return;
      const origin = /** @type {Element} */ (event.target);
      if (origin.closest(interactive)) return;
      const card = /** @type {HTMLElement | null} */ (origin.closest(cardSelector));
      if (!card || card.parentElement !== grid || !enabled(card, origin)) return;
      const { pointerId: pointer, clientX: x, clientY: y } = event;
      const listeners = new AbortController();
      const { signal } = listeners;
      /** @type {Gesture} */
      const current = { pointer, card, x, y, listeners, grouped: true };
      gesture = current;
      current.timer = setTimeout(() => {
        if (card.parentElement !== grid || !enabled(card, origin)) {
          finish();
          return;
        }
        const cards = /** @type {HTMLElement[]} */ ([...grid.children]);
        current.start = cards.filter(item => !item.hidden && item.dataset.id).map(idOf);
        const { preview, bounds, targetIndicator } = floatingPreview(card);
        Object.assign(current, { preview, targetIndicator, dx: x - bounds.left, dy: y - bounds.top });
        grid.setPointerCapture(pointer);
        card.classList.add('dragging');
        grid.classList.add('is-dragging');
        schedule(current);
      }, holdMs);
      window.addEventListener(
        'pointermove',
        move => {
          if (move.pointerId !== pointer) return;
          current.x = move.clientX;
          current.y = move.clientY;
          if (current.preview) schedule(current);
          else if (Math.hypot(current.x - x, current.y - y) > moveTolerance) finish();
        },
        { signal },
      );
      window.addEventListener(
        'scroll',
        () => {
          if (current.preview && current.targetIndicator) schedule(current);
        },
        { signal, passive: true },
      );
      window.addEventListener(
        'pointerup',
        up => {
          if (up.pointerId !== pointer) return;
          if (current.preview) {
            cancelAnimationFrame(current.frame ?? 0);
            current.x = up.clientX;
            current.y = up.clientY;
            paint(current, false);
          }
          finish(inside(up.clientX, up.clientY));
        },
        { signal },
      );
      for (const type of /** @type {const} */ (['pointercancel', 'lostpointercapture']))
        window.addEventListener(
          type,
          cancel => {
            if (cancel.pointerId === pointer && (type !== 'lostpointercapture' || cancel.target === grid)) finish();
          },
          { signal },
        );
      window.addEventListener(
        'keydown',
        key => {
          if (key.key === 'Escape') {
            key.preventDefault();
            finish();
          }
        },
        { capture: true, signal },
      );
      for (const type of ['blur', 'resize', 'pagehide']) window.addEventListener(type, () => finish(), { signal });
    },
    options,
  );

  // Before a hold, a vertical touch move scrolls normally. After a hold, keep
  // the browser from starting a pan and cancelling the captured pointer.
  grid.addEventListener(
    'touchmove',
    event => {
      if (gesture?.preview && event.cancelable) event.preventDefault();
    },
    { ...options, passive: false },
  );
  grid.addEventListener(
    'contextmenu',
    event => {
      // The browsers send a pointer event here, although the declared type is older.
      if (gesture && /** @type {PointerEvent} */ (event).pointerType !== 'mouse') event.preventDefault();
    },
    options,
  );
  for (const type of /** @type {const} */ (['click', 'dblclick']))
    grid.addEventListener(
      type,
      event => {
        if (event.detail && performance.now() < suppressUntil) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      { ...options, capture: true },
    );

  return {
    cancel: () => finish(),
    dispose() {
      bindings.abort();
      finish();
    },
  };
}
