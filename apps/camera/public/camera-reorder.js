const holdMs = 380;
const moveTolerance = 9;
const interactive = 'button, input, select, summary, a, .ptz-controls, .archive-screen';

function floatingPreview(card) {
  const preview = document.createElement('div');
  preview.className = 'camera-drag-preview';
  preview.setAttribute('aria-hidden', 'true');
  const bounds = card.getBoundingClientRect();
  preview.style.width = `${bounds.width}px`;
  preview.style.height = `${bounds.height}px`;
  const video = card.querySelector('.video-layer video');
  if (video?.videoWidth && video.videoHeight) {
    const frame = document.createElement('canvas');
    frame.width = Math.min(640, video.videoWidth);
    frame.height = Math.round(frame.width * video.videoHeight / video.videoWidth);
    try {
      frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
      preview.append(frame);
    } catch { /* A frame may disappear while the stream reconnects. */ }
  }
  const name = document.createElement('span');
  name.dir = 'auto';
  name.textContent = card.querySelector('.tile-name').textContent;
  preview.append(name);
  document.body.append(preview);
  return { preview, bounds };
}

export function bindCameraReorder(grid, { enabled, previewOrder, commit, restore }) {
  let gesture;
  let suppressUntil = 0;

  function finish(save = false) {
    const current = gesture;
    if (!current) return;
    gesture = undefined;
    clearTimeout(current.timer);
    cancelAnimationFrame(current.frame);
    current.listeners.abort();
    if (!current.preview) return;
    if (grid.hasPointerCapture(current.pointer)) grid.releasePointerCapture(current.pointer);
    current.preview.remove();
    current.card.classList.remove('dragging');
    grid.classList.remove('is-dragging');
    suppressUntil = performance.now() + 400;
    if (save && current.order) commit(current.order, current.card.dataset.id, current.grouped);
    else restore();
  }

  function inside(x, y) {
    const bounds = grid.getBoundingClientRect();
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom &&
      x >= 0 && x < innerWidth && y >= 0 && y < innerHeight;
  }

  function paint(current) {
    current.frame = undefined;
    const { x, y, card, start, preview, dx, dy } = current;
    const scroll = document.scrollingElement;
    const gridBounds = grid.getBoundingClientRect();
    preview.style.transform = `translate3d(${x - dx}px, ${y - dy}px, 0)`;
    // Layout changes can put another tile under a stationary pointer. Keep the
    // visible proposal until the pointer or the scroll position actually moves.
    if (inside(x, y) && (x !== current.hitX || y !== current.hitY || scroll.scrollTop !== current.hitScroll)) {
      Object.assign(current, { hitX: x, hitY: y, hitScroll: scroll.scrollTop });
      const target = document.elementFromPoint(x, y)?.closest('.camera-card');
      if (target?.parentElement === grid && target !== card) {
        const id = card.dataset.id;
        const ids = current.order ?? start;
        const next = ids.filter(other => other !== id);
        next.splice(ids.indexOf(target.dataset.id), 0, id);
        const changed = next.some((other, index) => other !== start[index]);
        const grouped = !changed || current.grouped && card.dataset.room === target.dataset.room;
        current.order = changed ? next : undefined;
        current.grouped = grouped;
        previewOrder(next, grouped);
      }
    }
    const edge = 64;
    if (x >= gridBounds.left && x <= gridBounds.right && y >= 0 && y < innerHeight) {
      const speed = y < edge ? (y - edge) / 4 : y > innerHeight - edge ? (y - innerHeight + edge) / 4 : 0;
      if ((speed < 0 && scroll.scrollTop > 0) || (speed > 0 && scroll.scrollTop + innerHeight < scroll.scrollHeight)) {
        window.scrollBy({ top: speed, behavior: 'instant' });
        schedule(current);
      }
    }
  }

  function schedule(current) {
    current.frame ??= requestAnimationFrame(() => paint(current));
  }

  grid.addEventListener('pointerdown', event => {
    if (gesture) {
      if (event.pointerId !== gesture.pointer) finish();
      return;
    }
    suppressUntil = 0;
    if (!event.isPrimary || event.button !== 0 || !enabled() || event.target.closest(interactive)) return;
    const card = event.target.closest('.tile-screen')?.closest('.camera-card');
    if (!card || card.hasAttribute('data-catalog-pending')) return;
    const { pointerId: pointer, clientX: x, clientY: y } = event;
    const listeners = new AbortController();
    const { signal } = listeners;
    const current = gesture = { pointer, card, x, y, listeners, grouped: true };
    current.timer = setTimeout(() => {
      if (!enabled() || card.parentElement !== grid || card.hasAttribute('data-catalog-pending')) { finish(); return; }
      current.start = [...grid.children].filter(item => item.dataset.id).map(item => item.dataset.id);
      const { preview, bounds } = floatingPreview(card);
      Object.assign(current, { preview, dx: x - bounds.left, dy: y - bounds.top });
      grid.setPointerCapture(pointer);
      card.classList.add('dragging');
      grid.classList.add('is-dragging');
      schedule(current);
    }, holdMs);
    window.addEventListener('pointermove', move => {
      if (move.pointerId !== pointer) return;
      current.x = move.clientX;
      current.y = move.clientY;
      if (current.preview) schedule(current);
      else if (Math.hypot(current.x - x, current.y - y) > moveTolerance) finish();
    }, { signal });
    window.addEventListener('pointerup', up => {
      if (up.pointerId !== pointer) return;
      if (current.preview) {
        cancelAnimationFrame(current.frame);
        current.x = up.clientX;
        current.y = up.clientY;
        paint(current);
      }
      finish(inside(up.clientX, up.clientY));
    }, { signal });
    for (const type of ['pointercancel', 'lostpointercapture']) window.addEventListener(type, cancel => {
      if (cancel.pointerId === pointer && (type !== 'lostpointercapture' || cancel.target === grid)) finish();
    }, { signal });
    window.addEventListener('keydown', key => {
      if (key.key === 'Escape') { key.preventDefault(); finish(); }
    }, { capture: true, signal });
    for (const type of ['blur', 'resize', 'pagehide']) window.addEventListener(type, () => finish(), { signal });
  });

  // Before a hold, a vertical touch move scrolls normally. After a hold, keep
  // the browser from starting a pan and cancelling the captured pointer.
  grid.addEventListener('touchmove', event => {
    if (gesture?.preview && event.cancelable) event.preventDefault();
  }, { passive: false });
  grid.addEventListener('contextmenu', event => {
    if (gesture && event.pointerType !== 'mouse') event.preventDefault();
  });
  for (const type of ['click', 'dblclick']) grid.addEventListener(type, event => {
    if (event.detail && performance.now() < suppressUntil) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  return { cancel: () => finish() };
}
