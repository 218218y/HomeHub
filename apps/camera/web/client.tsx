// What the page scripts mount. They import it from camera-shell.js, which holds the only copy of React on the page.
export { mountLivePage } from './cameras.tsx';
export { mountCameraCard } from './camera-card.tsx';
export type { Angle, AnglesView, SavedAngle } from './camera-angles.tsx';
export { mountCameraEditor } from './camera-editor.tsx';
export { mountCameraAccount } from './camera-account.tsx';
export type { SettingsActions } from './camera-settings.tsx';
export { mountDeviceSettings, type DeviceReply } from './device-settings.tsx';
export { mountFastVideos } from './fast-videos.tsx';
export type { FastVideoReport } from '../fast-video-rules.mts';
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
