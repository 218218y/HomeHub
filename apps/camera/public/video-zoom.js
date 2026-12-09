// Chromium/Edge represents a precision-touchpad pinch as Ctrl+wheel with
// pixel deltas. Its logarithmic scale needs a different gain from wheel notches.
export function wheelZoomFactor(deltaY, deltaMode = 0, ctrlKey = false) {
  const delta = deltaMode ? Math.sign(deltaY) * 80 : Math.max(-160, Math.min(160, deltaY));
  return Math.exp(-delta * (ctrlKey ? 0.01 : 0.003));
}

const interactive = 'button, input, select, textarea, [popover], .ptz-controls, .tile-quality, .live-recording';

export function attachZoom(surface, picture, enabled, signal) {
  const pointers = new Map();
  const resetButton = document.createElement('button');
  resetButton.type = 'button';
  resetButton.className = 'zoom-reset';
  resetButton.hidden = true;
  surface.append(resetButton);
  let scale = 1, x = 0, y = 0;

  function render() {
    const canvas = surface.getBoundingClientRect();
    const limitX = (scale - 1) * canvas.width / 2;
    const limitY = (scale - 1) * canvas.height / 2;
    x = Math.min(limitX, Math.max(-limitX, x));
    y = Math.min(limitY, Math.max(-limitY, y));
    picture.style.transform = scale === 1 ? '' : `translate(${x}px, ${y}px) scale(${scale})`;
    resetButton.hidden = scale === 1;
    const label = Math.round(scale * 100) + '%';
    resetButton.textContent = label;
    resetButton.setAttribute('aria-label', 'איפוס זום, ' + label);
    surface.classList.toggle('is-zoomed', scale > 1);
  }

  function reset() { scale = 1; x = y = 0; pointers.clear(); render(); }

  function zoomBy(factor, at, dx = 0, dy = 0) {
    const next = Math.max(1, Math.min(5, scale * factor));
    const box = surface.getBoundingClientRect();
    const cx = at.clientX - box.left - box.width / 2;
    const cy = at.clientY - box.top - box.height / 2;
    x = cx - (cx - x) * next / scale + dx;
    y = cy - (cy - y) * next / scale + dy;
    scale = next;
    render();
  }

  function gesture() {
    const [a, b] = pointers.values();
    if (!a) return;
    if (!b) return { clientX: a.clientX, clientY: a.clientY };
    return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
  }

  surface.addEventListener('wheel', event => {
    if (!enabled() || !event.deltaY || event.target.closest(interactive) || (scale === 1 && event.deltaY > 0 && !event.ctrlKey)) return;
    event.preventDefault();
    zoomBy(wheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey), event);
  }, { passive: false, signal });
  surface.addEventListener('pointerdown', event => {
    if (!enabled() || event.target.closest(interactive) || pointers.size >= 2 ||
        (event.pointerType === 'mouse' && (event.button !== 0 || scale === 1))) return;
    pointers.set(event.pointerId, event);
    surface.setPointerCapture(event.pointerId);
  }, { signal });
  surface.addEventListener('pointermove', event => {
    if (!pointers.has(event.pointerId)) return;
    const before = gesture();
    pointers.set(event.pointerId, event);
    const after = gesture();
    if (before.distance > 0 && after.distance > 0) {
      zoomBy(after.distance / before.distance, before, after.clientX - before.clientX, after.clientY - before.clientY);
    } else if (scale > 1) {
      x += after.clientX - before.clientX;
      y += after.clientY - before.clientY;
      render();
    }
  }, { signal });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    surface.addEventListener(name, event => pointers.delete(event.pointerId), { signal });
  }
  resetButton.addEventListener('click', reset, { signal });
  resetButton.addEventListener('dblclick', event => event.stopPropagation(), { signal });
  signal?.addEventListener('abort', () => { reset(); resetButton.remove(); }, { once: true });
  return { reset };
}
