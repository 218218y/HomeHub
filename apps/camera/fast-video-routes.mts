// The fast videos of one camera, for its page: the list, a new video or plan, and the finished file.
import { createReadStream } from 'node:fs';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { writeMedia } from './archive-output.mts';
import { cameraInventory, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { input, type Reply, type Send } from './device-request.mts';
import type { FastVideos } from './fast-videos.mts';

interface Options {
  videos: FastVideos;
  cameraId: (name: string) => string;
  /** The identity that a camera keeps when its name changes. */
  identities: (sources: Inventory['sources']) => Map<string, string>;
  send: Send;
  headers: OutgoingHttpHeaders;
  origin: string;
}
const route = /^\/api\/devices\/([a-f0-9]{24})\/fast-videos(?:\/([a-f0-9-]{36}))?$/;

export function fastVideoRoutes({ videos, cameraId, identities, send, headers, origin }: Options) {
  async function change(req: IncomingMessage, camera: string) {
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-camera-action'] !== 'fast-videos')
      throw new DeviceError('invalidRequest', 403);
    const { action, id, ...value } = (await input(req)) ?? {};
    switch (action) {
      case 'order':
        return videos.order(camera, value);
      case 'plan':
        return videos.plan(camera, value);
      case 'remove':
        return videos.remove(camera, String(id));
      case 'removePlan':
        return videos.removePlan(camera, String(id));
      default:
        throw new DeviceError('invalidRequest', 400);
    }
  }

  return async function handle(req: IncomingMessage, res: Reply, url: URL) {
    const match = route.exec(url.pathname);
    if (!match) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const { sources } = await cameraInventory();
      const name = [...sources.keys()].find(name => cameraId(name) === match[1]);
      const camera = name && identities(sources).get(name);
      if (!camera || !sources.get(name)?.recordings) throw new DeviceError('unsupported', 404);
      const reading = req.method === 'GET' || req.method === 'HEAD';
      if (match[2]) {
        if (!reading) throw new DeviceError('invalidRequest', 405);
        const { path, bytes, from } = await videos.open(camera, match[2]);
        const media = { key: match[2], file: path, bytes, type: 'video/mp4', offset: '0', readers: 0 };
        const files = { read: (_: unknown, start: number, end: number) => createReadStream(path, { start, end }) };
        const download = url.searchParams.get('download') === '1';
        await writeMedia(res, req, files, media, from, name, headers, download, abort.signal);
        return true;
      }
      if (url.search) throw new DeviceError('invalidRequest', 400);
      if (!reading) await change(req, camera);
      send(res, 200, 'application/json', JSON.stringify(await videos.report(camera)));
    } catch (error) {
      if (res.headersSent || res.destroyed || res.writableEnded) res.destroy();
      else {
        const known = error instanceof DeviceError ? error : new DeviceError('fastVideoWriteFailed', 500);
        send(res, known.status, 'application/json', JSON.stringify({ error: known.message }));
      }
    }
    return true;
  };
}
