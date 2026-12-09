export const workerErrors = new Set(['invalidRequest', 'invalidCamera', 'profileUnavailable', 'profileSignIn',
  'cameraUnavailable', 'unsupported', 'cameraBusy', 'archiveUnavailable', 'archiveCatalogInvalid',
  'clipMissing', 'clipIncomplete', 'sessionExpired', 'timedOut',
  'addressLookupFailed', 'clipTooLarge', 'transport', 'deviceAuthentication', 'deviceAuthResponse', 'cameraCancelled', 'powerUnverified',
  'cameraEventsUnavailable']);
export const errorStatuses: Partial<Record<string, number>> = {
  invalidRequest: 400, cameraBusy: 409, clipMissing: 404, sessionExpired: 410, timedOut: 504, clipTooLarge: 413,
  initialFrameTimeout: 504, cameraCancelled: 499, unverifiedBuild: 503,
};
export const mediaQueueLimit = 16 * 1024 * 1024;

export class DeviceError extends Error {
  readonly status: number;

  constructor(code: string, status = 502) {
    super(code);
    this.status = status;
  }
}

export const videoType = /^video\/mp4(?:; codecs="[\w., -]+")?$/i;
