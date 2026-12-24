// A single inactivity policy for controls drawn over live and archived pictures.
export const playbackControlsDelay = 2500;

/**
 * @param {HTMLElement} root
 * @param {{className?: string, signal?: AbortSignal}} [options]
 */
export function bindPlaybackActivity(root, { className = 'playback-active', signal } = {}) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {number | undefined} */
  let lastX;
  /** @type {number | undefined} */
  let lastY;
  const hide = () => {
    clearTimeout(timer);
    root.classList.remove(className);
  };
  const reveal = () => {
    clearTimeout(timer);
    root.classList.add(className);
    timer = setTimeout(hide, playbackControlsDelay);
  };
  /**
   * @template {keyof HTMLElementEventMap} T
   * @param {T} type
   * @param {(event: HTMLElementEventMap[T]) => void} handler
   * @param {AddEventListenerOptions} [options]
   */
  const listen = (type, handler, options = {}) =>
    root.addEventListener(type, handler, { ...options, ...(signal && { signal }) });
  listen('pointerenter', event => {
    lastX = event.clientX;
    lastY = event.clientY;
    reveal();
  });
  listen('pointermove', event => {
    if (event.clientX === lastX && event.clientY === lastY) return;
    lastX = event.clientX;
    lastY = event.clientY;
    reveal();
  });
  listen('pointerleave', event => {
    lastX = lastY = undefined;
    if (event.pointerType !== 'touch') hide();
  });
  for (const type of /** @type {const} */ ([
    'pointerdown',
    'pointerup',
    'pointercancel',
    'focusin',
    'keydown',
    'wheel',
  ]))
    listen(type, reveal, type === 'wheel' ? { passive: true } : {});
  // An open popover is kept visible by CSS. Give the user a fresh interval
  // when it closes, even if the pointer did not move during the selection.
  listen(
    'toggle',
    event => {
      if (/** @type {Element} */ (event.target).matches('[popover]') && event.newState === 'closed') reveal();
    },
    { capture: true },
  );
  signal?.addEventListener('abort', hide, { once: true });
  return { reveal, hide };
}
