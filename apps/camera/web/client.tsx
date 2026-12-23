import { createRoot } from 'react-dom/client';
import { CameraTheme } from './theme.tsx';

const directory = new URL(/* @vite-ignore */ '.', import.meta.url);
void import(/* @vite-ignore */ new URL('browser-state.js', directory).href)
  .then(module => module.browserState)
  .catch(() => {
    /* The page still has its local preference. */
  });
const theme = document.getElementById('camera-theme');
if (theme) createRoot(theme).render(<CameraTheme icons={new URL('icons.svg', directory).href} />);

export { mountArchiveTimeline } from './archive-timeline-view.tsx';
export { mountLivePlayback } from './live-playback-controls.tsx';
export { mountLiveQuality } from './live-quality.tsx';
export { mountReviewControls } from './review-controls.tsx';
export { mountCameraSettings } from './camera-settings.tsx';
export { mountCameraEditor } from './camera-editor.tsx';
export { mountCameraAccount } from './camera-account.tsx';
