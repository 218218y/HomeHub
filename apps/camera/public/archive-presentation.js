// Presentation only: never recreates the video or changes the playback session.
export function archivePresentation(workspace, { initiallyActive = true, externalFullscreen } = {}) {
  const screen = workspace.querySelector('.archive-screen');
  const overlay = workspace.querySelector('.archive-overlay');
  const video = screen.querySelector('video');
  const fullscreenButton = screen.querySelector('.archive-fullscreen');
  const timePreview = workspace.querySelector('.archive-time-preview');
  const pressed = new Set();
  let idleTimer, fallbackFullscreen = false, active = false, generation = 0, listeners;
  const host = externalFullscreen?.host ?? workspace;
  const inFullscreen = () => externalFullscreen?.active() ?? (document.fullscreenElement === workspace || fallbackFullscreen);

  function revealControls() {
    if (!active) return;
    host.classList.remove('archive-idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(hideControls, 3200);
  }
  function hideControls() {
    if (!active || !inFullscreen() || (!externalFullscreen && video.hidden) || pressed.size ||
        !timePreview.hidden || host.querySelector(':focus-visible') ||
        overlay.querySelector('.archive-gap-next:not([hidden]), .archive-player-status:not(:empty), .archive-navigation-status[data-important]') ||
        (document.activeElement instanceof HTMLSelectElement && overlay.contains(document.activeElement))) return;
    host.classList.add('archive-idle');
  }
  function fullscreenState() {
    const full = inFullscreen();
    if (fullscreenButton) {
      fullscreenButton.setAttribute('aria-label', full ? 'צא ממסך מלא' : 'מסך מלא');
      fullscreenButton.title = fullscreenButton.getAttribute('aria-label');
      fullscreenButton.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (full ? 'fullscreen-exit' : 'fullscreen'));
    }
    revealControls();
  }
  function clearFallback() {
    fallbackFullscreen = false;
    workspace.classList.remove('archive-fallback-fullscreen');
    document.body.classList.remove('archive-fullscreen-open');
  }
  async function toggleFullscreen() {
    if (!active) return;
    if (fallbackFullscreen) { clearFallback(); fullscreenState(); return; }
    if (document.fullscreenElement === workspace) {
      try { await document.exitFullscreen(); } catch { revealControls(); }
      return;
    }
    if (document.fullscreenElement) return;
    const attempt = ++generation;
    try {
      if (!workspace.requestFullscreen) throw new Error('Fullscreen unavailable');
      await workspace.requestFullscreen();
      if ((!active || attempt !== generation) && document.fullscreenElement === workspace) await document.exitFullscreen();
    } catch {
      if (!active || attempt !== generation) return;
      fallbackFullscreen = true;
      workspace.classList.add('archive-fallback-fullscreen');
      document.body.classList.add('archive-fullscreen-open');
      fullscreenState();
    }
  }
  fullscreenButton?.addEventListener('click', () => void toggleFullscreen());
  if (!externalFullscreen) screen.addEventListener('dblclick', event => {
    if (!event.target.closest('button')) { event.preventDefault(); void toggleFullscreen(); }
  });
  const observer = new MutationObserver(revealControls);
  function open() {
    if (active) return;
    active = true;
    listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener('fullscreenchange', fullscreenState, { signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && fallbackFullscreen) { event.preventDefault(); void toggleFullscreen(); }
    }, { signal });
    host.addEventListener('pointermove', revealControls, { signal });
    host.addEventListener('pointerdown', event => {
      if (event.pointerType === 'touch' && host.classList.contains('archive-idle')) {
        event.preventDefault();
        event.stopPropagation();
      }
      pressed.add(event.pointerId);
      revealControls();
    }, { signal, capture: true });
    for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, event => {
      if (pressed.delete(event.pointerId)) revealControls();
    }, { signal });
    window.addEventListener('blur', () => { pressed.clear(); revealControls(); }, { signal });
    host.addEventListener('focusin', revealControls, { signal });
    host.addEventListener('focusout', revealControls, { signal });
    host.addEventListener('wheel', revealControls, { passive: true, signal });
    observer.observe(video, { attributes: true, attributeFilter: ['hidden'] });
    for (const status of overlay.querySelectorAll('.archive-player-status, .archive-navigation-status, .archive-download-status')) {
      observer.observe(status, { childList: true, characterData: true, subtree: true });
    }
    fullscreenState();
  }
  if (initiallyActive) open();

  return {
    get fullscreen() { return inFullscreen(); },
    open,
    close() {
      active = false;
      generation++;
      listeners?.abort();
      observer.disconnect();
      clearTimeout(idleTimer);
      pressed.clear();
      host.classList.remove('archive-idle');
      if (fallbackFullscreen) clearFallback();
      if (!externalFullscreen && document.fullscreenElement === workspace) void document.exitFullscreen().catch(() => {});
      fullscreenState();
    },
    preview(at, format) {
      timePreview.hidden = at === null;
      if (at !== null) timePreview.textContent = format(at);
      revealControls();
    },
    exitFullscreen() { if (inFullscreen()) void toggleFullscreen(); },
  };
}
