import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { EngineStreams } from './camera-addresses.mts';
import { createDeviceService } from './device-service.mts';
import { cameraInventory } from './device-inventory.mts';
import { cameraCatalog } from './camera-catalog.mts';
import { catalogShell } from './catalog-html.mts';
import { dataDirectory } from './runtime-paths.mts';
import { runTool, startTool, stopWorkers, type ToolOperation } from './device-tool.mts';
import { cameraEnrollment } from './camera-enrollment.mts';
import { nextXiaomiAccount } from './camera-account-freshness.mts';
import { archiveAddress, serveArchiveSocket } from './archive-socket.mts';
import { leaseCheckMs, serveLiveSocket } from './live-socket.mts';
import { observeGo2rtcMse } from './go2rtc-recording.mts';
import { DeviceError } from './device-protocol.mts';
import type { Reply } from './device-request.mts';
import { liveNetworkCheck } from './live-network.mts';
import { cameraPresentation, presentationInput, saveCameraPresentation } from './camera-presentation.mts';
import { managedShutdown, preflight } from './managed-http.mts';
import { observeRequest } from './request-log.mts';
import { cameraPublicAssets } from './camera-public-assets.mts';
import { readerSource } from './public/bounded-json.js';
import { cameraLayoutId } from './public/camera-inventory.js';

const host = '127.0.0.1';
const defaultCameraPort = 38737;
const defaultArchiveBrokerPort = 40945;
const port = Number(process.env.CAMERA_HUB_PORT || defaultCameraPort);
const origin = 'http://' + host + ':' + port;
const configuredBroker = process.env.CAMERA_ARCHIVE_BROKER_PORT;
if (configuredBroker !== undefined && !/^[1-9]\d{3,4}$/.test(configuredBroker)) {
  throw new Error('Invalid Camera archive broker port');
}
const archiveBrokerPort =
  configuredBroker === undefined
    ? port === defaultCameraPort
      ? defaultArchiveBrokerPort
      : null
    : Number(configuredBroker);
if (
  archiveBrokerPort !== null &&
  (archiveBrokerPort > 65535 ||
    archiveBrokerPort < 1024 ||
    archiveBrokerPort === port ||
    archiveBrokerPort === defaultCameraPort ||
    port === defaultArchiveBrokerPort ||
    (port === defaultCameraPort) !== (archiveBrokerPort === defaultArchiveBrokerPort))
) {
  throw new Error('Camera and archive broker ports must belong to the same local profile');
}
const nativeArchive = archiveBrokerPort === null ? null : { origin, broker: 'http://127.0.0.1:' + archiveBrokerPort };
const engine = 'http://127.0.0.1:' + Number(process.env.CAMERA_GO2RTC_PORT || 38736);
const home = 'http://127.0.0.1:' + Number(process.env.HOMEHUB_PORT || 38732);
const version = process.env.HOMEHUB_RELEASE_VERSION || '1.0.0';
const recordingEngineVersions = new Set(['1.10.0', '1.11.0']);
const engineVersion = await readFile(new URL('./release.json', import.meta.url), 'utf8').then(
  text => {
    const expected = JSON.parse(text).go2rtcVersion;
    if (expected === undefined) return null;
    if (typeof expected !== 'string' || !/^\d+\.\d+\.\d+$/.test(expected))
      throw new Error('Invalid Camera engine version in release manifest');
    return expected;
  },
  error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  },
);
const assets = new Map<string, [file: string, type: string]>([
  ...cameraPublicAssets.map((file): [string, [string, string]] => [
    '/assets/' + file,
    [file, file.endsWith('.css') ? 'text/css' : 'text/javascript'],
  ]),
  ['/cameras/', ['cameras.html', 'text/html']],
  ['/cameras/recordings/', ['recordings.html', 'text/html']],
  ['/assets/floating-notice.css', ['floating-notice.css', 'text/css']],
  ['/assets/base.css', ['base.css', 'text/css']],
  ['/assets/camera-archive.css', ['camera-archive.css', 'text/css']],
  ['/assets/presentation.css', ['presentation.css', 'text/css']],
  ['/assets/heebo-hebrew.woff2', ['heebo-hebrew.woff2', 'font/woff2']],
  ['/assets/heebo-latin.woff2', ['heebo-latin.woff2', 'font/woff2']],
  ['/assets/presentation.js', ['presentation.js', 'text/javascript']],
  ['/assets/theme.js', ['theme.js', 'text/javascript']],
  ['/assets/icons.svg', ['icons.svg', 'image/svg+xml']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/assets/home-shortcuts.js', ['home-shortcuts.js', 'text/javascript']],
  ['/assets/pointer-reorder.js', ['pointer-reorder.js', 'text/javascript']],
  ['/assets/camera-shell.js', ['camera-shell.js', 'text/javascript']],
]);
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "media-src 'self' blob:",
    ["connect-src 'self'", 'ws://' + host + ':' + port, nativeArchive?.broker].filter(Boolean).join(' '),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

type Catalog = Awaited<ReturnType<ReturnType<typeof cameraCatalog>['update']>>;
let catalog: Catalog | undefined;
let catalogTime = 0;
let catalogRequest: Promise<Catalog> | undefined;
let accountTask: Promise<unknown> | undefined;
const accountRefreshPoll = 40 * 1000;
const savedAccountFile = new URL('camera-xiaomi.dpapi', dataDirectory);
const nextAccountRequest = new Map<string, number>();
const accountOperations = new Map<string | undefined, ToolOperation>([
  ['preview', 'xiaomiDiscovery'],
  ['import', 'xiaomiImport'],
  ['refresh', 'xiaomiRefresh'],
]);
const enrollment = cameraEnrollment({
  origin,
  send,
  start: startTool,
  busy: () => Boolean(accountTask),
  async changed() {
    await catalogRequest?.catch(() => {});
    catalogTime = 0;
  },
});

async function refreshImportedAccounts() {
  if (accountTask || enrollment.active()) return;
  accountTask = (async () => {
    if (
      !(await stat(savedAccountFile).then(
        file => file.isFile(),
        () => false,
      ))
    )
      return;
    const reply = await runTool({}, 'xiaomiStatus', {}, AbortSignal.timeout(6000));
    const status = JSON.parse(reply.toString());
    const xiaomiAccount = nextXiaomiAccount(status.saved);
    if (xiaomiAccount) {
      await runTool({}, 'xiaomiRefresh', { xiaomiAccount }, AbortSignal.timeout(32000));
      await catalogRequest?.catch(() => {});
      catalogTime = 0;
    }
  })();
  try {
    await accountTask;
  } catch {
    /* Keep the last account inventory after an unsuccessful background refresh. */
  } finally {
    accountTask = undefined;
  }
}

async function accountRequest(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (url.search) return send(res, 400);
  const [, , , action, account, savedAction] = url.pathname.split('/');
  const json = (value: unknown, status = 200) => send(res, status, 'application/json', JSON.stringify(value));
  if (req.method === 'GET' && !action) {
    try {
      const reply = await runTool({}, 'xiaomiStatus', {}, AbortSignal.timeout(6000));
      return json(JSON.parse(reply.toString()));
    } catch {
      return json({ error: 'profileUnavailable' }, 503);
    }
  }
  const logout = account && !savedAction;
  const operation = logout ? 'xiaomiLogout' : accountOperations.get(savedAction ?? action);
  if (req.method !== (logout ? 'DELETE' : 'POST') || !operation) return send(res, 405);
  if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'xiaomi-account') return send(res, 403);
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return send(res, 400);
  if (accountTask || enrollment.active() || Date.now() < (nextAccountRequest.get(operation) ?? 0))
    return json({ error: 'cameraBusy' }, 429);
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  // Once accepted, finish removing the saved credential and releasing its
  // workers even if the confirmation dialog closes before the reply.
  const signal = logout ? AbortSignal.timeout(8000) : AbortSignal.any([controller.signal, AbortSignal.timeout(32000)]);
  const task = runTool({}, operation, account ? { xiaomiAccount: account } : {}, signal);
  accountTask = task;
  try {
    const reply = await task.finally(() => (logout ? stopWorkers(account) : undefined));
    const result = JSON.parse(reply.toString());
    if (operation !== 'xiaomiDiscovery') {
      await catalogRequest?.catch(() => {});
      catalogTime = 0;
    }
    if (!res.destroyed) return json(result);
  } catch (error) {
    const { message } = error as Error;
    const code = ['profileSignIn', 'invalidRequest', 'timedOut'].includes(message) ? message : 'profileUnavailable';
    if (!res.destroyed) return json({ error: code }, code === 'invalidRequest' ? 409 : 503);
  } finally {
    nextAccountRequest.set(operation, Date.now() + 15000);
    accountTask = undefined;
    res.removeListener('close', disconnect);
  }
}

function send(
  res: Reply,
  status: number,
  type = 'text/plain',
  content: string | Buffer = '',
  extraHeaders: OutgoingHttpHeaders = {},
) {
  res.writeHead(status, {
    ...securityHeaders,
    ...extraHeaders,
    'Content-Type': type.startsWith('font/') ? type : type + '; charset=utf-8',
  });
  res.end(content);
}

async function fetchEngine(path: string, signal = AbortSignal.timeout(3000)) {
  const response = await fetch(engine + path, { signal, redirect: 'error' });
  if (!response.ok) throw new Error('go2rtc is unavailable');
  return response;
}

async function readEngineStreams({ signal }: { signal?: AbortSignal } = {}): Promise<EngineStreams | null> {
  const deadline = AbortSignal.timeout(3000);
  try {
    const response = await fetchEngine('/api/streams', signal ? AbortSignal.any([deadline, signal]) : deadline);
    const list: Record<string, { consumers?: unknown; producers?: unknown }> = await response.json();
    if (
      !list ||
      typeof list !== 'object' ||
      Array.isArray(list) ||
      Object.values(list).some(
        stream =>
          !stream ||
          typeof stream !== 'object' ||
          Array.isArray(stream) ||
          (stream.consumers != null && !Array.isArray(stream.consumers)) ||
          (stream.producers != null &&
            (!Array.isArray(stream.producers) ||
              stream.producers.some(producer => !producer || typeof producer !== 'object' || Array.isArray(producer)))),
      )
    )
      throw new Error('Unexpected go2rtc catalog');
    return list as EngineStreams;
  } catch (error) {
    signal?.throwIfAborted();
    // The configured engine is local. A refused connection means there is no
    // listener; a timeout or bad response leaves producer ownership unknown.
    if ((error as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') return null;
    throw new DeviceError('engineUnavailable', 503);
  }
}

const cameraId = (name: string) => createHash('sha256').update(name).digest('hex').slice(0, 24);
const catalogSources = cameraCatalog(dataDirectory, cameraId);
const checkLiveNetwork = liveNetworkCheck();
const deviceService = createDeviceService({
  readEngineStreams,
  async updateSource(name, source) {
    const query = new URLSearchParams({ name, src: source });
    const response = await fetch(engine + '/api/streams?' + query, {
      method: 'PATCH',
      signal: AbortSignal.timeout(3000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('go2rtc rejected a camera address update');
    await response.body?.cancel();
  },
  cameraId,
  send,
  headers: securityHeaders,
  origin,
});

async function serviceHealth() {
  const [go2rtc, streamState, { build, ...device }] = await Promise.all([
    fetchEngine('/api')
      .then(response => response.json())
      .then(info => {
        const version = /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?$/.test(info.version) ? info.version : null;
        return { available: Boolean(version), version };
      })
      .catch(() => ({ available: false, version: null })),
    readEngineStreams().catch(() => undefined),
    deviceService.health(),
  ]);
  const versionMatches = engineVersion === null || go2rtc.version?.replace(/^v/, '') === engineVersion;
  const streamsReadable = Boolean(streamState);
  const engineReady = go2rtc.available && versionMatches && streamsReadable;
  const nativeReady = device.available && device.manifestVerified;
  const independentNative = nativeReady && device.directChannels > 0;
  const ready = preflight ? engineReady && nativeReady : engineReady || independentNative;
  const degradation =
    go2rtc.available && !versionMatches
      ? 'engineVersionMismatch'
      : (device.addressRecoveryIssue ??
        device.addressSettingsIssue ??
        (device.addressRecoveryOrphans
          ? 'addressRecoveryOrphaned'
          : device.addressRecoveryPending
            ? 'addressRecoveryPending'
            : !device.manifestVerified
              ? 'unverifiedBuild'
              : !device.available
                ? 'nativeDeviceUnavailable'
                : device.archiveCache.failedDeletions
                  ? 'archiveCacheCleanupPending'
                  : !engineReady
                    ? 'engineUnavailable'
                    : null));
  return {
    service: 'camera-hub',
    version,
    processId: process.pid,
    ready,
    status: ready && !degradation ? 'ready' : 'degraded',
    degradation,
    go2rtc: { ...go2rtc, streamsReadable },
    independentNative,
    device,
    build,
  };
}

function getCatalog(force = false) {
  if (catalogRequest) return catalogRequest;
  if (!force && Date.now() - catalogTime < 5000) return Promise.resolve(catalog!);

  catalogRequest = (async () => {
    const [streams, inventory] = await Promise.all([readEngineStreams().catch(() => null), cameraInventory()]);
    const identities = inventory.issue ? null : deviceService.identities(inventory.sources);
    const features = identities ? await deviceService.capabilities(inventory.sources) : new Map();
    catalog = await catalogSources.update({ streams, identities, features });
    if (!streams && !identities && !catalog.cameras.size) throw new Error('Camera catalogs are unavailable');
    catalogTime = Date.now();
    return catalog;
  })().finally(() => {
    catalogRequest = undefined;
  });

  return catalogRequest;
}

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

const server = createServer((req, res) =>
  observeRequest(req, res, async () => {
    if (!isLocalRequest(req)) return send(res, 403);
    try {
      const url = new URL(req.url!, origin);
      const path = url.pathname;
      if (preflight && (req.method !== 'GET' || !['/health/live', '/health'].includes(path))) return send(res, 403);
      if (path === '/api/xiaomi-account/signin') return await enrollment.handle(req, res, url);
      if (/^\/api\/xiaomi-account(?:\/(?:preview|import|refresh|saved\/[a-f0-9]{64}(?:\/refresh)?))?$/.test(path)) {
        return await accountRequest(req, res, url);
      }
      if (await deviceService.handle(req, res, url)) return;
      const presentation = /^\/api\/cameras\/([0-9a-f]{24})\/presentation$/.exec(path);
      if (presentation && req.method === 'PATCH') {
        if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'presentation') return send(res, 403);
        const camera = (await getCatalog()).cameras.get(presentation[1]!);
        if (!camera) return send(res, 404);
        const value = await presentationInput(req);
        if (!value) return send(res, 400);
        try {
          await saveCameraPresentation(camera.layoutId, value);
        } catch (error) {
          const invalid = error instanceof SyntaxError;
          const conflict = (error as { code?: string }).code === 'presentationConflict';
          return send(
            res,
            invalid || conflict ? 409 : 503,
            'application/json',
            JSON.stringify({
              error: conflict ? 'presentationConflict' : invalid ? 'presentationInvalid' : 'presentationUnreadable',
            }),
          );
        }
        return send(res, 200, 'application/json', JSON.stringify({ alias: value.alias, room: value.room }));
      }
      if (!['GET', 'HEAD'].includes(req.method!)) return send(res, 405);
      if (path === '/health/live') return send(res, 200, 'application/json', JSON.stringify({ service: 'camera-hub' }));
      if (path === '/health')
        return send(res, 200, 'application/json', JSON.stringify({ ...(await serviceHealth()), preflight }));
      if (path === '/assets/runtime.js') {
        return send(
          res,
          200,
          'text/javascript',
          "export const mount = new URL('../', import.meta.url).pathname.slice(0, -1);\n" +
            'export const nativeArchive = mount ? null : ' +
            JSON.stringify(nativeArchive) +
            ';\n',
        );
      }
      if (path === '/') {
        res.writeHead(302, { ...securityHeaders, Location: home + '/' }).end();
        return;
      }
      if (path === '/cameras') {
        res.writeHead(308, { ...securityHeaders, Location: '/cameras/' + url.search }).end();
        return;
      }
      if (path === '/cameras/recordings') {
        res.writeHead(308, { ...securityHeaders, Location: '/cameras/recordings/' + url.search }).end();
        return;
      }
      if (path === '/api/cameras/presentation') {
        const { labels, issue } = await cameraPresentation();
        return send(res, 200, 'application/json', JSON.stringify({ labels: Object.fromEntries(labels), issue }));
      }
      if (path === '/api/cameras') {
        const [shortcut, ...duplicates] = url.searchParams.getAll('homeShortcut');
        if (duplicates.length || (shortcut !== undefined && !cameraLayoutId(shortcut))) {
          return send(res, 400, 'application/json', '{"error":"invalidShortcut"}');
        }
        const [{ cameras, go2rtcAvailable, inventoryAvailable, revision, sources }, { labels, issue }] =
          await Promise.all([getCatalog(shortcut === undefined), cameraPresentation()]);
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
        return send(
          res,
          200,
          'application/json',
          JSON.stringify({
            cameras: rows,
            go2rtcAvailable,
            inventoryAvailable,
            revision,
            sources,
            presentationIssue: issue,
          }),
        );
      }
      const liveNetwork = /^\/api\/cameras\/([0-9a-f]{24})\/live-network$/.exec(path);
      if (liveNetwork) {
        const channel = (await getCatalog()).cameras.get(liveNetwork[1]!);
        if (!channel) return send(res, 404);
        return send(res, 200, 'application/json', JSON.stringify({ issue: await checkLiveNetwork(channel.stream) }));
      }
      if (path === '/engine/video-rtc.js') {
        const response = await fetchEngine('/video-rtc.js');
        return send(res, 200, 'text/javascript', await response.text());
      }
      const asset = assets.get(path);
      if (!asset) return send(res, 404);
      const [file, type] = asset;
      const content = await readFile(
        file === 'bounded-json.js' ? new URL(readerSource) : new URL('./public/' + file, import.meta.url),
      ).catch(error => {
        if (
          error.code === 'ENOENT' &&
          [
            'base.css',
            'camera-archive.css',
            'theme.js',
            'icons.svg',
            'favicon.svg',
            'heebo-hebrew.woff2',
            'heebo-latin.woff2',
            'presentation.css',
            'presentation.js',
            'pointer-reorder.js',
            'floating-notice.css',
            'home-shortcuts.js',
          ].includes(file)
        ) {
          return readFile(new URL('../../shared/ui/' + file, import.meta.url));
        }
        if (error.code === 'ENOENT' && ['cameras.html', 'recordings.html', 'camera-shell.js'].includes(file)) {
          return readFile(new URL('./.web/' + file, import.meta.url));
        }
        throw error;
      });
      if (file === 'cameras.html' && req.method === 'GET') {
        const [cached, { labels }] = await Promise.all([catalogSources.cached(), cameraPresentation()]);
        const ids = url.searchParams.getAll('homeShortcut');
        const shortcut =
          req.headers['sec-fetch-dest'] === 'iframe' &&
          req.headers['sec-fetch-site'] === 'same-site' &&
          ids.length === 1 &&
          /^[A-Za-z0-9_:-]{1,96}$/.test(ids[0]!);
        return send(
          res,
          200,
          type,
          catalogShell(content.toString('utf8'), cached, labels, shortcut ? ids[0] : undefined),
          shortcut
            ? {
                'Content-Security-Policy': securityHeaders['Content-Security-Policy'].replace(
                  "frame-ancestors 'none'",
                  'frame-ancestors ' + home,
                ),
              }
            : {},
        );
      }
      return send(res, 200, type, content, type.startsWith('font/') ? { 'Cache-Control': 'max-age=604800' } : {});
    } catch {
      return send(res, 503, 'application/json', '{"error":"unavailable"}');
    }
  }),
);

function rejectUpgrade(socket: Duplex, status: string) {
  if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

server.on('upgrade', async (req, socket, head) => {
  if (preflight) return socket.destroy();
  let peer: Socket | undefined;
  const disconnect = new AbortController();
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    disconnect.abort();
    peer?.destroy();
  });
  if (!isLocalRequest(req) || req.headers.origin !== origin) return rejectUpgrade(socket, '403 Forbidden');
  if (!req.url?.startsWith('/stream?')) return rejectUpgrade(socket, '400 Bad Request');
  const url = new URL(req.url, origin);
  const id = url.searchParams.get('id') ?? '';
  const key = req.headers['sec-websocket-key'] ?? '';
  const tab = url.searchParams.get('tab');
  if (
    req.method !== 'GET' ||
    url.pathname !== '/stream' ||
    !/^[0-9a-f]{24}$/.test(id) ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
    (tab !== null && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(tab))
  ) {
    return rejectUpgrade(socket, '400 Bad Request');
  }

  if (url.searchParams.get('mode') === 'read') {
    const recording = archiveAddress(url);
    if (!recording) return rejectUpgrade(socket, '400 Bad Request');
    await serveArchiveSocket(req, socket as Socket, head, key, recording, deviceService.handle);
    return;
  }

  if (url.searchParams.has('mode')) {
    const owner = url.searchParams.get('view') ?? '';
    if (
      url.searchParams.get('mode') !== 'archive' ||
      !/^[a-f0-9-]{36}$/.test(owner) ||
      [...url.searchParams.keys()].some(
        name => !['id', 'mode', 'view'].includes(name) || url.searchParams.getAll(name).length !== 1,
      )
    ) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    await serveLiveSocket(
      socket as Socket,
      head,
      key,
      (signal, onLive) => deviceService.holdArchive(id, owner, signal, () => onLive('ready', Buffer.alloc(0))),
      leaseCheckMs,
    );
    return;
  }

  if (url.searchParams.has('engine')) {
    const owner = url.searchParams.get('view') ?? '';
    const ticket = url.searchParams.get('control');
    const dual = url.searchParams.get('dual');
    const quality = url.searchParams.get('quality');
    if (
      url.searchParams.get('engine') !== 'xiaomi' ||
      !/^[a-f0-9-]{36}$/.test(owner) ||
      (ticket !== null && !/^[a-f0-9]{48}$/.test(ticket)) ||
      (dual !== null && dual !== '1') ||
      (quality !== null && !['low', 'high'].includes(quality)) ||
      [...url.searchParams.keys()].some(
        name =>
          !['id', 'engine', 'view', 'control', 'dual', 'tab', 'quality'].includes(name) ||
          url.searchParams.getAll(name).length !== 1,
      )
    ) {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    await serveLiveSocket(socket as Socket, head, key, (signal, onLive) =>
      deviceService.streamLive(id, owner, signal, onLive, ticket, dual === '1', tab, quality ?? undefined),
    );
    return;
  }

  const view = url.searchParams.get('view');
  if (
    (view !== null && (!tab || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(view))) ||
    [...url.searchParams.keys()].some(
      name => !['id', 'tab', 'view'].includes(name) || url.searchParams.getAll(name).length !== 1,
    )
  ) {
    return rejectUpgrade(socket, '400 Bad Request');
  }
  // A WebSocket cannot keep streaming after either TCP peer has ended its input.
  // End the other leg as well so a half-open upstream cannot retain our lease.
  socket.once('end', () => socket.destroy());
  let channel;
  try {
    channel = (await getCatalog()).cameras.get(id);
  } catch {
    return rejectUpgrade(socket, '503 Service Unavailable');
  }
  if (!channel) return rejectUpgrade(socket, '404 Not Found');
  if (!channel.stream) return rejectUpgrade(socket, '503 Service Unavailable');
  if (socket.destroyed) return;
  let release: Awaited<ReturnType<typeof deviceService.holdLive>>;
  try {
    release = await deviceService.holdLive(channel.name, tab, () => socket.destroy(), disconnect.signal);
  } catch {
    return rejectUpgrade(socket, '503 Service Unavailable');
  }
  if (!release) return rejectUpgrade(socket, '409 Conflict');
  if (socket.destroyed) {
    release();
    return;
  }
  const recording =
    view && channel.features?.go2rtcRecording
      ? await (async () => {
          if (engineVersion && !recordingEngineVersions.has(engineVersion)) return;
          const budget = AbortSignal.any([disconnect.signal, AbortSignal.timeout(700)]);
          const info = await fetchEngine('/api', budget).then(response => response.json());
          const actual = typeof info?.version === 'string' ? info.version.replace(/^v/, '') : '';
          if (recordingEngineVersions.has(actual) && (!engineVersion || actual === engineVersion)) {
            return deviceService.recordEngineStream(id, view, tab!, disconnect.signal);
          }
        })().catch(() => undefined)
      : undefined;
  if (socket.destroyed) {
    recording?.close();
    release();
    return;
  }
  socket.once('close', () => recording?.close());

  const target = new URL('/api/ws', engine);
  target.searchParams.set('src', channel.name);
  const connection = request(target, {
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      Origin: engine,
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
  });

  socket.once('close', () => connection.destroy());
  connection.setTimeout(5000, () => connection.destroy());
  connection.once('close', () => {
    if (!peer) release();
  });
  connection.on('error', () => rejectUpgrade(socket, '502 Bad Gateway'));
  connection.on('response', response => {
    response.resume();
    rejectUpgrade(socket, '502 Bad Gateway');
  });
  connection.on('upgrade', (response, stream, upstreamHead) => {
    peer = stream;
    stream.on('error', () => socket.destroy());
    stream.once('end', () => stream.destroy());
    stream.once('close', () => {
      release();
      socket.destroy();
    });
    if (socket.destroyed) return stream.destroy();
    stream.setTimeout(0);
    const accept = response.headers['sec-websocket-accept'];
    if (typeof accept !== 'string') {
      rejectUpgrade(socket, '502 Bad Gateway');
      return stream.destroy();
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
        'Upgrade: websocket\r\nSec-WebSocket-Accept: ' +
        accept +
        '\r\n\r\n',
    );
    if (head.length) stream.write(head);
    socket.pipe(stream);
    if (recording) {
      const observation = observeGo2rtcMse(recording);
      observation.pipe(socket);
      if (upstreamHead.length) observation.write(upstreamHead);
      stream.pipe(observation);
    } else {
      if (upstreamHead.length) socket.write(upstreamHead);
      stream.pipe(socket);
    }
  });
  connection.end();
});

const accountRefresh = preflight ? undefined : setInterval(refreshImportedAccounts, accountRefreshPoll).unref();
const firstAccountRefresh = preflight ? undefined : setTimeout(refreshImportedAccounts, 1000).unref();
managedShutdown(server, async () => {
  clearInterval(accountRefresh);
  clearTimeout(firstAccountRefresh);
  enrollment.stop();
  await deviceService.drain();
});
server.listen(port, host, () => process.stdout.write('Camera Hub ' + origin + '/\n'));
