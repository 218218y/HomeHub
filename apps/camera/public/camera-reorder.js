import { bindPointerReorder } from './pointer-reorder.js';

/** @param {HTMLElement} card */
function floatingPreview(card) {
  const preview = document.createElement('div');
  preview.className = 'camera-drag-preview';
  preview.setAttribute('aria-hidden', 'true');
  const bounds = card.getBoundingClientRect();
  preview.style.width = `${bounds.width}px`;
  preview.style.height = `${bounds.height}px`;
  /** @type {HTMLVideoElement | null} */
  const video = card.querySelector('.video-layer video');
  if (video?.videoWidth && video.videoHeight) {
    const frame = document.createElement('canvas');
    frame.width = Math.min(640, video.videoWidth);
    frame.height = Math.round((frame.width * video.videoHeight) / video.videoWidth);
    try {
      frame.getContext('2d')?.drawImage(video, 0, 0, frame.width, frame.height);
      preview.append(frame);
    } catch {
      /* A frame may disappear while the stream reconnects. */
    }
  }
  const name = document.createElement('span');
  name.dir = 'auto';
  name.textContent = card.querySelector('.tile-name')?.textContent ?? '';
  preview.append(name);
  // A full-size floating camera can cover the entire destination. Paint its
  // feedback independently above the preview, not inside the target card.
  const targetIndicator = document.createElement('div');
  targetIndicator.className = 'camera-reorder-indicator';
  targetIndicator.setAttribute('aria-hidden', 'true');
  targetIndicator.hidden = true;
  const label = document.createElement('span');
  label.textContent = 'יעד העברה';
  targetIndicator.append(label);
  document.body.append(preview, targetIndicator);
  return { preview, bounds, targetIndicator };
}

/**
 * @param {HTMLElement} grid
 * @param {Pick<Parameters<typeof bindPointerReorder>[1], 'commit' | 'sameGroup'> & {enabled: () => boolean}} options
 */
export function bindCameraReorder(grid, { enabled, ...callbacks }) {
  return bindPointerReorder(grid, {
    ...callbacks,
    cardSelector: '.camera-card',
    deferPreview: true,
    enabled: (card, origin) =>
      enabled() && Boolean(origin.closest('.tile-screen')) && !card.hasAttribute('data-catalog-pending'),
    floatingPreview,
  });
}
