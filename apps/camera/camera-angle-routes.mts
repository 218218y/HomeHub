// The saved angles of one camera, for its page: the list with its changes, and the picture of an angle.
import type { IncomingMessage } from 'node:http';
import type { CameraAngles } from './camera-angles.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { input, targetFor, type Reply, type Send } from './device-request.mts';

interface Options {
  angles: CameraAngles;
  cameraId: (name: string) => string;
  /** The identity that a camera keeps when its name changes. */
  identities: (sources: Inventory['sources']) => Map<string, string>;
  /** Lets one change at a time reach the camera. */
  changeSetting: <T>(target: CameraTarget, work: () => Promise<T>) => Promise<T>;
  send: Send;
  origin: string;
}
const route = /^\/api\/devices\/([a-f0-9]{24})\/angles(?:\/([a-f0-9]{24}))?$/;
/** A picture is sent with its angle. */
const requestLimit = 160 * 1024;

export function cameraAngleRoutes({ angles, cameraId, identities, changeSetting, send, origin }: Options) {
  return async function handle(req: IncomingMessage, res: Reply, url: URL) {
    const match = route.exec(url.pathname);
    if (!match) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data: unknown, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    try {
      const { sources } = await cameraInventory();
      const name = [...sources.keys()].find(name => cameraId(name) === match[1]);
      const camera = name && identities(sources).get(name);
      const target = targetFor(sources.get(name!));
      if (!camera || !target?.move) throw new DeviceError('unsupported', 404);
      if (match[2]) {
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        send(res, 200, 'image/jpeg', await angles.picture(camera, match[2]));
        return true;
      }
      if (url.search) throw new DeviceError('invalidRequest', 400);
      if (req.method === 'GET') json(await angles.list(target, camera, abort.signal));
      else {
        if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-camera-action'] !== 'angles')
          throw new DeviceError('invalidRequest', 403);
        const change = await input(req, requestLimit);
        json(await changeSetting(target, () => angles.change(target, camera, change, abort.signal)));
      }
    } catch (error) {
      if (res.headersSent || res.destroyed || res.writableEnded) return true;
      const known = error instanceof DeviceError ? error : new DeviceError('anglesUnreadable', 500);
      json({ error: known.message }, known.status);
    }
    return true;
  };
}
