/**
 * @typedef {{
 *   listeners: AbortController, pending: boolean, restore: boolean, inert: HTMLElement[],
 *   active?: boolean, fallback?: boolean, closing?: boolean
 * }} Session
 */
/** @type {Session | undefined} */
let fullscreenOwner;

// Keep the player in its original DOM tree, including when the browser blocks
// the Fullscreen API (for example in an embedded browser).
/**
 * @param {HTMLElement} host
 * @param {HTMLButtonElement | null} button
 * @param {(full: boolean) => void} onChange
 */
export function bindFullscreen(host, button, onChange) {
  /** @type {Session | undefined} */
  let session;

  /** @param {Session} current @param {boolean} fallback */
  function activate(current, fallback) {
    if (current.active) return;
    current.active = true;
    current.fallback = fallback;
    host.classList.add('viewer-fullscreen');
    if (fallback) {
      host.classList.add('viewer-fullscreen-fallback');
      document.documentElement.classList.add('viewer-scroll-lock');
      /** @type {HTMLElement} */
      let branch = host;
      while (branch !== document.body && branch.parentElement) {
        const parent = branch.parentElement;
        for (const child of parent.children) {
          const sibling = /** @type {HTMLElement} */ (child);
          if (sibling === branch || sibling.inert) continue;
          sibling.inert = true;
          current.inert.push(sibling);
        }
        branch = parent;
      }
    }
    onChange(true);
    if (fallback && !host.contains(document.activeElement)) button?.focus({ preventScroll: true });
  }

  /** @param {Session} current */
  function reset(current) {
    session = fullscreenOwner = undefined;
    current.listeners.abort();
    for (const sibling of current.inert) sibling.inert = false;
    document.documentElement.classList.remove('viewer-scroll-lock');
    host.classList.remove('viewer-fullscreen', 'viewer-fullscreen-fallback');
    if (current.active) onChange(false);
    if (current.fallback && current.restore && host.isConnected) button?.focus({ preventScroll: true });
  }

  async function close(restore = true) {
    const current = session;
    if (!current) return;
    current.closing = true;
    current.restore = restore;
    if (document.fullscreenElement === host) {
      try {
        await document.exitFullscreen();
      } catch {
        current.closing = false;
        return;
      }
    }
    if (session === current && !current.pending) reset(current);
  }

  async function toggle() {
    if (session) {
      await close();
      return;
    }
    if (fullscreenOwner || document.fullscreenElement || !host.isConnected) return;
    /** @type {Session} */
    const current = { listeners: new AbortController(), pending: true, restore: true, inert: [] };
    session = fullscreenOwner = current;
    const { signal } = current.listeners;
    document.addEventListener(
      'fullscreenchange',
      () => {
        if (document.fullscreenElement === host) {
          if (!current.closing) activate(current, false);
        } else if (current.active && !current.fallback) {
          reset(current);
        }
      },
      { signal },
    );
    document.addEventListener(
      'keydown',
      event => {
        if (event.key !== 'Escape' || event.defaultPrevented || !current.fallback) return;
        event.preventDefault();
        void close();
      },
      { signal },
    );
    try {
      if (document.fullscreenEnabled && host.requestFullscreen) await host.requestFullscreen();
    } catch {
      /* Use the viewport presentation if the native request is denied. */
    }
    current.pending = false;
    if (session !== current) return;
    if (current.closing || !host.isConnected) {
      await close(current.restore);
      return;
    }
    activate(current, document.fullscreenElement !== host);
  }

  return {
    toggle,
    close,
    get active() {
      return Boolean(session?.active);
    },
  };
}
