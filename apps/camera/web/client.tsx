import { mountView } from './mounted-view.tsx';
import { CameraTheme } from './theme.tsx';

const directory = new URL(/* @vite-ignore */ '.', import.meta.url);
void import(/* @vite-ignore */ new URL('browser-state.js', directory).href)
  .then(module => module.browserState)
  .catch(() => {
    /* The page still has its local preference. */
  });
// On the live page the button is part of the page itself.
const theme = document.getElementById('camera-theme');
if (theme) mountView(theme, CameraTheme, {});

export { mountLivePage } from './cameras.tsx';
export { mountCameraCard } from './camera-card.tsx';
export { mountCameraEditor } from './camera-editor.tsx';
export { mountCameraAccount } from './camera-account.tsx';
export type { SettingsActions } from './camera-settings.tsx';
export { mountDeviceSettings, type DeviceReply } from './device-settings.tsx';
export { mountPowerConfirmation } from './power-confirmation.tsx';
export { mountArchiveTimeline } from './archive-timeline-view.tsx';
export { mountReviewControls } from './review-controls.tsx';
