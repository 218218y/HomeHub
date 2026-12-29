// The WebSockets of the camera pages: a recording, a hold on the archive, live from the camera itself,
// or live through the go2rtc engine.
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { archiveAddress, serveArchiveSocket } from './archive-socket.mts';
import type { catalogReader } from './catalog-reader.mts';
import type { createDeviceService } from './device-service.mts';
import { relayEngineStream } from './engine-relay.mts';
import { leaseCheckMs, serveLiveSocket } from './live-socket.mts';
import { origin, rejectUpgrade } from './server-profile.mts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const viewer = /^[a-f0-9-]{36}$/;

/** Every parameter is a known one and appears once. */
const holdsOnly = ({ searchParams }: URL, ...names: string[]) =>
  [...searchParams.keys()].every(name => names.includes(name) && searchParams.getAll(name).length === 1);

function readUpgrade(req: IncomingMessage) {
  if (req.method !== 'GET' || !req.url?.startsWith('/stream?')) return;
  const url = new URL(req.url, origin);
  const id = url.searchParams.get('id') ?? '';
  const key = req.headers['sec-websocket-key'] ?? '';
  const tab = url.searchParams.get('tab');
  if (
    url.pathname !== '/stream' ||
    !/^[0-9a-f]{24}$/.test(id) ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
    (tab !== null && !uuid.test(tab))
  )
    return;
  return { url, id, key, tab };
}

/** A hold keeps the camera's recordings for one viewer while it moves between them. */
function archiveHold(url: URL) {
  const owner = url.searchParams.get('view') ?? '';
  if (url.searchParams.get('mode') !== 'archive' || !viewer.test(owner) || !holdsOnly(url, 'id', 'mode', 'view'))
    return;
  return owner;
}

function nativeLive(url: URL) {
  const owner = url.searchParams.get('view') ?? '';
  const ticket = url.searchParams.get('control');
  const dual = url.searchParams.get('dual');
  const quality = url.searchParams.get('quality');
  if (
    url.searchParams.get('engine') !== 'xiaomi' ||
    !viewer.test(owner) ||
    (ticket !== null && !/^[a-f0-9]{48}$/.test(ticket)) ||
    (dual !== null && dual !== '1') ||
    (quality !== null && !['low', 'high'].includes(quality)) ||
    !holdsOnly(url, 'id', 'engine', 'view', 'control', 'dual', 'tab', 'quality')
  )
    return;
  return { owner, ticket, dual: dual === '1', quality: quality ?? undefined };
}

/** Serves one upgrade that is already known to come from the camera pages of this computer. */
export async function serveStream(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  devices: ReturnType<typeof createDeviceService>,
  catalog: ReturnType<typeof catalogReader>,
) {
  const upgrade = readUpgrade(req);
  if (!upgrade) return rejectUpgrade(socket, '400 Bad Request');
  const { url, id, key, tab } = upgrade;

  if (url.searchParams.get('mode') === 'read') {
    const recording = archiveAddress(url);
    if (!recording) return rejectUpgrade(socket, '400 Bad Request');
    return serveArchiveSocket(req, socket, head, key, recording, devices.handle);
  }
  if (url.searchParams.has('mode')) {
    const owner = archiveHold(url);
    if (!owner) return rejectUpgrade(socket, '400 Bad Request');
    return serveLiveSocket(
      socket,
      head,
      key,
      (signal, onLive) => devices.holdArchive(id, owner, signal, () => onLive('ready', Buffer.alloc(0))),
      leaseCheckMs,
    );
  }
  if (url.searchParams.has('engine')) {
    const live = nativeLive(url);
    if (!live) return rejectUpgrade(socket, '400 Bad Request');
    return serveLiveSocket(socket, head, key, (signal, onLive) =>
      devices.streamLive(id, live.owner, signal, onLive, live.ticket, live.dual, tab, live.quality),
    );
  }

  const view = url.searchParams.get('view');
  if ((view !== null && (!tab || !uuid.test(view))) || !holdsOnly(url, 'id', 'tab', 'view'))
    return rejectUpgrade(socket, '400 Bad Request');
  return relayEngineStream(socket, head, { id, key, tab, view }, devices, catalog);
}
