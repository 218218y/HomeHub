import { createHash } from 'node:crypto';

/** What the home calls a camera in its rules. A camera's page identity belongs to one computer; this one is shared. */
export const sharedCameraKey = (did: string) =>
  createHash('sha256')
    .update(JSON.stringify(['camera-rule', did]))
    .digest('hex')
    .slice(0, 24);
