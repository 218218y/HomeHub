// What the page scripts mount. They import it from camera-shell.js, which holds the only copy of React on the page.
const directory = new URL(/* @vite-ignore */ '.', import.meta.url);
void import(/* @vite-ignore */ new URL('browser-state.js', directory).href)
  .then(module => module.browserState)
  .catch(() => {
    /* The page still has its local preference. */
  });

export { mountLivePage } from './cameras.tsx';
export { mountCameraCard } from './camera-card.tsx';
export { mountCameraEditor } from './camera-editor.tsx';
export { mountCameraAccount } from './camera-account.tsx';
export type { SettingsActions } from './camera-settings.tsx';
export { mountDeviceSettings, type DeviceReply } from './device-settings.tsx';
export { mountPowerConfirmation } from './power-confirmation.tsx';
export { mountArchiveDialog } from './archive-dialog.tsx';
export { mountArchiveTimeline } from './archive-timeline-view.tsx';
export {
  mountArchivePlayer,
  mountCardWorkspace,
  mountReviewTile,
  type ArchiveWorkspace,
} from './archive-workspace.tsx';
export { mountRecordingsPage } from './recordings.tsx';
