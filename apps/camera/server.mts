// The camera service: who may ask, which part answers, and the service's start and end.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { cameraPresentation, presentationInput, saveCameraPresentation } from './camera-presentation.mts';
import { cameraRules } from './camera-rules.mts';
import { cameraId, catalogReader } from './catalog-reader.mts';
import { catalogShell } from './catalog-html.mts';
import { createDeviceService } from './device-service.mts';
import { fetchEngine, readEngineStreams, updateEngineSource } from './engine-client.mts';
import { liveNetworkCheck } from './live-network.mts';
import { managedShutdown, preflight } from './managed-http.mts';
import { pageFile } from './page-files.mts';
import { cameraLayoutId } from './public/camera-inventory.js';
import { observeRequest } from './request-log.mts';
import { home, host, nativeArchive, origin, port, rejectUpgrade, securityHeaders, send } from './server-profile.mts';
import { serviceHealth } from './service-health.mts';
import { serveStream } from './stream-upgrades.mts';
import { xiaomiAccountRoutes } from './xiaomi-account-routes.mts';

const checkLiveNetwork = liveNetworkCheck();
const deviceService = createDeviceService({
  readEngineStreams,
  updateSource: updateEngineSource,
  cameraId,
  send,
  headers: securityHeaders,
  origin,
});
const catalog = catalogReader(deviceService);
const accounts = xiaomiAccountRoutes(() => catalog.expire());

const json = (res: ServerResponse, status: number, value: unknown) =>
  send(res, status, 'application/json', JSON.stringify(value));

function isLocalRequest(req: IncomingMessage) {
  return (
    req.headers.host === host + ':' + port &&
    (!req.headers.origin || req.headers.origin === origin) &&
    (!['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'] as string) ||
      (req.method === 'GET' &&
        req.headers['sec-fetch-mode'] === 'navigate' &&
        ['/', '/cameras', '/cameras/', '/cameras/recordings', '/cameras/recordings/'].includes(
          req.url?.split('?')[0] ?? '',
        )))
  );
}

async function savePresentation(req: IncomingMessage, res: ServerResponse, id: string) {
  if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'presentation') return send(res, 403);
  const camera = (await catalog.read()).cameras.get(id);
  if (!camera) return send(res, 404);
  const value = await presentationInput(req);
  if (!value) return send(res, 400);
  try {
    await saveCameraPresentation(camera.layoutId, value);
  } catch (error) {
    if (error instanceof SyntaxError) return json(res, 409, { error: 'presentationInvalid' });
    if ((error as { code?: string }).code === 'presentationConflict')
      return json(res, 409, { error: 'presentationConflict' });
    return json(res, 503, { error: 'presentationUnreadable' });
  }
  return json(res, 200, { alias: value.alias, room: value.room });
}

async function listCameras(res: ServerResponse, url: URL) {
  const [shortcut, ...duplicates] = url.searchParams.getAll('homeShortcut');
  if (duplicates.length || (shortcut !== undefined && !cameraLayoutId(shortcut)))
    return json(res, 400, { error: 'invalidShortcut' });
  const [{ cameras, go2rtcAvailable, inventoryAvailable, revision, sources }, { labels, issue }] = await Promise.all([
    catalog.read(shortcut === undefined),
    cameraPresentation(),
  ]);
  const rows = [];
  for (const [id, { name, label, layoutId, stream, features, engineConfigured, membership }] of cameras) {
    if (shortcut && (layoutId ?? id) !== shortcut) continue;
    rows.push({
      id,
      name: label || name,
      layoutId,
      go2rtcAvailable: Boolean(stream),
      go2rtcConfigured: engineConfigured,
      membership,
      features,
      ...labels.get(layoutId),
    });
  }
  return json(res, 200, {
    cameras: rows,
    go2rtcAvailable,
    inventoryAvailable,
    revision,
    sources,
    presentationIssue: issue,
  });
}

/** The camera page arrives with the cameras that were known last, so that it does not begin empty. */
async function sendCatalogPage(req: IncomingMessage, res: ServerResponse, url: URL, type: string, page: Buffer) {
  const [cached, { labels }] = await Promise.all([catalog.cached(), cameraPresentation()]);
  const ids = url.searchParams.getAll('homeShortcut');
  const shortcut =
    req.headers['sec-fetch-dest'] === 'iframe' &&
    req.headers['sec-fetch-site'] === 'same-site' &&
    ids.length === 1 &&
    /^[A-Za-z0-9_:-]{1,96}$/.test(ids[0]!);
  // Only the page of one shortcut may lie inside the home page.
  const policy = securityHeaders['Content-Security-Policy'].replace(
    "frame-ancestors 'none'",
    'frame-ancestors ' + home,
  );
  return send(
    res,
    200,
    type,
    catalogShell(page.toString('utf8'), cached, labels, shortcut ? ids[0] : undefined),
    shortcut ? { 'Content-Security-Policy': policy } : {},
  );
}

const redirect = (res: ServerResponse, status: number, location: string) =>
  res.writeHead(status, { ...securityHeaders, Location: location }).end();

async function answer(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url!, origin);
  const path = url.pathname;
  if (preflight && (req.method !== 'GET' || !['/health/live', '/health'].includes(path))) return send(res, 403);
  if (await accounts.handle(req, res, url)) return;
  if (await deviceService.handle(req, res, url)) return;
  const presentation = /^\/api\/cameras\/([0-9a-f]{24})\/presentation$/.exec(path);
  if (presentation && req.method === 'PATCH') return await savePresentation(req, res, presentation[1]!);
  if (!['GET', 'HEAD'].includes(req.method!)) return send(res, 405);
  switch (path) {
    case '/health/live':
      return json(res, 200, { service: 'camera-hub' });
    case '/health':
      return json(res, 200, { ...(await serviceHealth(deviceService)), preflight });
    case '/':
      return redirect(res, 302, home + '/');
    case '/cameras':
    case '/cameras/recordings':
      return redirect(res, 308, path + '/' + url.search);
    case '/api/cameras/presentation': {
      const { labels, issue } = await cameraPresentation();
      return json(res, 200, { labels: Object.fromEntries(labels), issue });
    }
    case '/api/cameras/schedules': {
      const { cameras } = await catalog.read(false);
      const targets = await deviceService.scheduleTargets();
      const schedules = [];
      for (const [key, id] of Object.entries(targets)) {
        const camera = cameras.get(id);
        if (!camera) continue;
        const data = await cameraRules(key, undefined, [], undefined, true);
        if (!data) continue;
        for (const rule of data.rules)
          schedules.push({
            ...rule,
            device: id,
            name: camera.label || camera.name,
            pending: data.pending,
            conflict: data.conflict,
          });
      }
      return json(res, 200, { schedules });
    }
    case '/api/camera-rule-targets':
      return json(res, 200, await deviceService.scheduleTargets());
    case '/api/cameras':
      return await listCameras(res, url);
    case '/assets/runtime.js':
      return send(
        res,
        200,
        'text/javascript',
        "export const mount = new URL('../', import.meta.url).pathname.slice(0, -1);\n" +
          `export const nativeArchive = mount ? null : ${JSON.stringify(nativeArchive)};\n`,
      );
    case '/engine/video-rtc.js':
      return send(res, 200, 'text/javascript', await (await fetchEngine('/video-rtc.js')).text());
  }
  const liveNetwork = /^\/api\/cameras\/([0-9a-f]{24})\/live-network$/.exec(path);
  if (liveNetwork) {
    const channel = (await catalog.read()).cameras.get(liveNetwork[1]!);
    if (!channel) return send(res, 404);
    return json(res, 200, { issue: await checkLiveNetwork(channel.stream) });
  }
  const asset = await pageFile(path);
  if (!asset) return send(res, 404);
  const { file, type, content } = asset;
  if (file === 'cameras.html' && req.method === 'GET') return await sendCatalogPage(req, res, url, type, content);
  return send(res, 200, type, content, type.startsWith('font/') ? { 'Cache-Control': 'max-age=604800' } : {});
}

const server = createServer((req, res) =>
  observeRequest(req, res, async () => {
    if (!isLocalRequest(req)) return send(res, 403);
    try {
      return await answer(req, res);
    } catch {
      return json(res, 503, { error: 'unavailable' });
    }
  }),
);

server.on('upgrade', (req, socket, head) => {
  if (preflight) return socket.destroy();
  socket.on('error', () => socket.destroy());
  if (!isLocalRequest(req) || req.headers.origin !== origin) return rejectUpgrade(socket, '403 Forbidden');
  serveStream(req, socket as Socket, head, deviceService, catalog).catch(() => socket.destroy());
});

if (!preflight) {
  accounts.start();
  deviceService.start().catch(() => {});
}
managedShutdown(server, async () => {
  accounts.stop();
  await deviceService.drain();
});
server.listen(port, host, () => process.stdout.write('Camera Hub ' + origin + '/\n'));
