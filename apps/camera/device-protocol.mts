export const workerErrors = new Set([
  'invalidRequest',
  'invalidCamera',
  'profileUnavailable',
  'profileSignIn',
  'cameraUnavailable',
  'unsupported',
  'cameraBusy',
  'archiveUnavailable',
  'archiveCatalogInvalid',
  'archiveCardMissing',
  'clipMissing',
  'clipIncomplete',
  'sessionExpired',
  'timedOut',
  'addressLookupFailed',
  'clipTooLarge',
  'transport',
  'addressConflict',
  'deviceAuthentication',
  'deviceAuthResponse',
  'cameraCancelled',
  'powerUnverified',
  'cameraDetectionNotSent',
  'cameraSettingsUnverified',
  'cameraSettingRejected',
  'cameraAnglesChanged',
  'cameraEventsUnavailable',
  'livePeerClosed',
  'liveReadTimeout',
  'liveReadEOF',
  'liveReadFailed',
]);
export const errorStatuses: Partial<Record<string, number>> = {
  invalidRequest: 400,
  cameraBusy: 409,
  clipMissing: 404,
  sessionExpired: 410,
  timedOut: 504,
  clipTooLarge: 413,
  initialFrameTimeout: 504,
  cameraCancelled: 499,
  unverifiedBuild: 503,
  cameraDetectionNotSent: 503,
  cameraSettingRejected: 409,
  cameraAnglesChanged: 409,
};
// The native bridge may need 350 ms to stop talk, 450 ms to stop media,
// and 1 s to notify/close CS2. Allow that bounded cleanup before killing it.
// Keep the physical lease until the child really exits.
export const workerCleanupMs = 2400;
export const nativeReleaseMs = workerCleanupMs + 400;

export const mediaQueueLimit = 16 * 1024 * 1024;

export class DeviceError extends Error {
  readonly status: number;

  constructor(code: string, status = 502) {
    super(code);
    this.status = status;
  }
}

export const videoType = /^video\/mp4(?:; codecs="[\w., -]+")?$/i;
