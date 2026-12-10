import { createRoot } from 'react-dom/client';
import { CameraTheme } from './theme.tsx';

const directory = new URL(/* @vite-ignore */ '.', import.meta.url);
void import(/* @vite-ignore */ new URL('browser-state.js', directory).href)
  .then(module => module.browserState).catch(() => { /* The page still has its local preference. */ });
// The playback controller owns its live DOM. React mounts only the interactive theme control.
const theme = document.getElementById('camera-theme');
if (theme) createRoot(theme).render(<CameraTheme icons={new URL('icons.svg', directory).href} />);

export { mountArchiveTimeline } from './archive-timeline-view.tsx';
