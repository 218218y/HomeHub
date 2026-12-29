// Live through the go2rtc engine. The page's socket owns everything that is opened for it: the lease of
// the camera, the recording of what is shown, and the connection to the engine all close with it.
import { request } from 'node:http';
import type { Socket } from 'node:net';
import type { catalogReader } from './catalog-reader.mts';
import type { createDeviceService } from './device-service.mts';
import { engineInfo } from './engine-client.mts';
import { observeGo2rtcMse } from './go2rtc-recording.mts';
import { engine, engineVersion, rejectUpgrade } from './server-profile.mts';

const recordingEngineVersions = new Set(['1.10.0', '1.11.0']);

type Devices = ReturnType<typeof createDeviceService>;
type Viewer = { id: string; key: string; tab: string | null; view: string | null };
type Recording = Awaited<ReturnType<Devices['recordEngineStream']>>;

/** Only an engine whose stream format was checked is recorded. A failure here leaves live without a recording. */
async function recordStream({ id, tab, view }: Viewer, devices: Devices, closed: AbortSignal) {
  if (engineVersion && !recordingEngineVersions.has(engineVersion)) return;
  const { version } = await engineInfo(AbortSignal.any([closed, AbortSignal.timeout(700)]));
  const actual = version?.replace(/^v/, '') ?? '';
  if (recordingEngineVersions.has(actual) && (!engineVersion || actual === engineVersion))
    return devices.recordEngineStream(id, view!, tab!, closed);
}

/** Connects the page to the engine. `release` is called once, when neither side can use the camera any more. */
function connect(
  socket: Socket,
  head: Buffer,
  { name, key }: { name: string; key: string },
  recording: Recording | undefined,
  release: () => void,
) {
  const target = new URL('/api/ws', engine);
  target.searchParams.set('src', name);
  const connection = request(target, {
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      Origin: engine,
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
    },
  });
  let connected = false;
  socket.once('close', () => connection.destroy());
  connection.setTimeout(5000, () => connection.destroy());
  connection.once('close', () => {
    if (!connected) release();
  });
  connection.on('error', () => rejectUpgrade(socket, '502 Bad Gateway'));
  connection.on('response', response => {
    response.resume();
    rejectUpgrade(socket, '502 Bad Gateway');
  });
  connection.on('upgrade', (response, stream, upstreamHead) => {
    connected = true;
    socket.once('close', () => stream.destroy());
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
}

export async function relayEngineStream(
  socket: Socket,
  head: Buffer,
  viewer: Viewer,
  devices: Devices,
  catalog: ReturnType<typeof catalogReader>,
) {
  const closed = new AbortController();
  socket.once('close', () => closed.abort());
  // A WebSocket cannot keep streaming after either TCP peer has ended its input.
  // End the other leg as well so a half-open upstream cannot retain our lease.
  socket.once('end', () => socket.destroy());
  let channel;
  try {
    channel = (await catalog.read()).cameras.get(viewer.id);
  } catch {
    return rejectUpgrade(socket, '503 Service Unavailable');
  }
  if (!channel) return rejectUpgrade(socket, '404 Not Found');
  if (!channel.stream) return rejectUpgrade(socket, '503 Service Unavailable');
  if (socket.destroyed) return;
  let release: Awaited<ReturnType<Devices['holdLive']>>;
  try {
    release = await devices.holdLive(channel.name, viewer.tab, () => socket.destroy(), closed.signal);
  } catch {
    return rejectUpgrade(socket, '503 Service Unavailable');
  }
  if (!release) return rejectUpgrade(socket, '409 Conflict');
  if (socket.destroyed) return release();
  const recording =
    viewer.view && channel.features?.go2rtcRecording
      ? await recordStream(viewer, devices, closed.signal).catch(() => undefined)
      : undefined;
  if (socket.destroyed) {
    recording?.close();
    return release();
  }
  socket.once('close', () => recording?.close());
  connect(socket, head, { name: channel.name, key: viewer.key }, recording, release);
}
