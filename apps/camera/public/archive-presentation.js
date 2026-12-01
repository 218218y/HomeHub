// Presentation only: never recreates the video or changes the playback session.
export function archivePresentation(workspace, { initiallyActive = true } = {}) {
  const screen = workspace.querySelector('.archive-screen');
  const overlay = workspace.querySelector('.archive-overlay');
  const video = screen.querySelector('video');
  const fullscreenButton = screen.querySelector('.archive-fullscreen');
  const timePreview = screen.querySelector('.archive-time-preview');
  const pressed = new Set();
  let idleTimer, fallbackFullscreen = false, active = initiallyActive, generation = 0;
  const inFullscreen = () => document.fullscreenElement === workspace || fallbackFullscreen;

  function revealControls() {
    if (!active) return;
    workspace.classList.remove('archive-idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(hideControls, 3200);
  }
  function hideControls() {
    if (!active || video.hidden || pressed.size || !timePreview.hidden || workspace.querySelector(':focus-visible') ||
        (document.activeElement instanceof HTMLSelectElement && overlay.contains(document.activeElement))) return;
    workspace.classList.add('archive-idle');
  }
  function fullscreenState() {
    const full = inFullscreen();
    fullscreenButton.setAttribute('aria-label', full ? 'צא ממסך מלא' : 'מסך מלא');
    fullscreenButton.title = fullscreenButton.getAttribute('aria-label');
    fullscreenButton.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (full ? 'fullscreen-exit' : 'fullscreen'));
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
  fullscreenButton.addEventListener('click', () => void toggleFullscreen());
  screen.addEventListener('dblclick', event => {
    if (!event.target.closest('button')) { event.preventDefault(); void toggleFullscreen(); }
  });
  document.addEventListener('fullscreenchange', fullscreenState);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && fallbackFullscreen) { event.preventDefault(); void toggleFullscreen(); }
  });
  workspace.addEventListener('pointermove', event => {
    const bounds = workspace.getBoundingClientRect();
    if (!inFullscreen() || event.clientY >= bounds.bottom - Math.max(100, overlay.offsetHeight + 20) ||
        event.clientY < bounds.top + 80 || pressed.size) revealControls();
  });
  workspace.addEventListener('pointerdown', event => { if (active) { pressed.add(event.pointerId); revealControls(); } });
  for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, event => {
    if (pressed.delete(event.pointerId)) revealControls();
  });
  window.addEventListener('blur', () => { pressed.clear(); revealControls(); });
  workspace.addEventListener('focusin', revealControls);
  workspace.addEventListener('focusout', revealControls);
  workspace.addEventListener('wheel', revealControls, { passive: true });
  new MutationObserver(revealControls).observe(video, { attributes: true, attributeFilter: ['hidden'] });

  return {
    get fullscreen() { return inFullscreen(); },
    open() { active = true; fullscreenState(); },
    close() {
      active = false;
      generation++;
      clearTimeout(idleTimer);
      pressed.clear();
      workspace.classList.remove('archive-idle');
      if (fallbackFullscreen) clearFallback();
      if (document.fullscreenElement === workspace) void document.exitFullscreen().catch(() => {});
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
