// Event image loading is separate from the recording player and its transport.
export function archiveEventImages(panel) {
  const list = panel?.querySelector('ul');
  const content = panel?.querySelector('.archive-event-content');
  const lifetime = new AbortController();
  let observer,
    queue = [];
  const active = new Set();
  function stop() {
    observer?.disconnect();
    observer = undefined;
    queue = [];
    for (const image of active) {
      image.onload = image.onerror = null;
      image.removeAttribute('src');
    }
    active.clear();
  }
  function pump() {
    if (lifetime.signal.aborted || !panel?.open) return;
    while (active.size < 2 && queue.length) {
      const image = queue.shift();
      if (!image.isConnected || image.hasAttribute('src')) continue;
      active.add(image);
      const done = failed => {
        if (!active.delete(image)) return;
        image.onload = image.onerror = null;
        image.parentElement.classList.toggle('image-failed', failed);
        if (failed) image.removeAttribute('src');
        else image.dataset.loaded = 'true';
        pump();
      };
      image.onload = () => done(false);
      image.onerror = () => done(true);
      image.src = image.dataset.url;
    }
  }
  function watch() {
    stop();
    if (lifetime.signal.aborted || !panel?.open || !list || !content) return;
    const current = new IntersectionObserver(
      entries => {
        if (observer !== current) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            queue = queue.filter(image => image !== entry.target);
            continue;
          }
          if (!entry.target.dataset.loaded && !active.has(entry.target) && !queue.includes(entry.target))
            queue.push(entry.target);
        }
        pump();
      },
      { root: content, rootMargin: '100px' },
    );
    observer = current;
    for (const image of list.querySelectorAll('img[data-url]:not([data-loaded])')) observer.observe(image);
  }
  panel?.addEventListener('toggle', watch, { signal: lifetime.signal });
  return {
    stop,
    watch,
    dispose() {
      lifetime.abort();
      stop();
    },
  };
}
