export const workerErrors = new Set(['invalidRequest', 'invalidCamera', 'profileUnavailable', 'profileSignIn',
  'cameraUnavailable', 'unsupported', 'cameraBusy', 'archiveUnavailable', 'clipMissing', 'clipIncomplete', 'sessionExpired', 'timedOut',
  'addressLookupFailed', 'clipTooLarge']);
export const errorStatuses = { cameraBusy: 409, clipMissing: 404, sessionExpired: 410, timedOut: 504, clipTooLarge: 413 };
export const mediaQueueLimit = 16 * 1024 * 1024;

export class DeviceError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}

export const videoType = /^video\/mp4(?:; codecs="[\w., -]+")?$/i;
