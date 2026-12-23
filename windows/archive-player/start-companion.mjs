import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { once } from 'node:events';
import { parseArgs, promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { playArchive } from './archive-playback.mjs';
import { archiveBroker, companionEndpoints } from './archive-broker.mjs';

const { values } = parseArgs({
  options: {
    ffmpeg: { type: 'string' },
    'ffmpeg-sha256': { type: 'string' },
    'camera-port': { type: 'string' },
    'broker-port': { type: 'string' },
  },
});

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

try {
  const { origin, cameraPort, brokerPort } = companionEndpoints(values['camera-port'], values['broker-port']);
  if (
    process.platform !== 'win32' ||
    !process.stdout.isTTY ||
    !values.ffmpeg ||
    !/^[a-f0-9]{64}$/i.test(values['ffmpeg-sha256'] ?? '')
  )
    throw new Error('Interactive Windows and verified FFmpeg are required');
  const host = fileURLToPath(new URL('ArchivePlayerHost.exe', import.meta.url));
  const manifest = JSON.parse(await readFile(new URL('archive-player.json', import.meta.url), 'utf8'));
  const ffmpeg = await realpath(values.ffmpeg);
  const [playerHash, ffmpegHash] = await Promise.all([digest(host), digest(ffmpeg)]);
  if (
    manifest.sha256 !== playerHash ||
    manifest.libVlc !== '3.0.24' ||
    ffmpegHash !== values['ffmpeg-sha256'].toLowerCase()
  ) {
    throw new Error('The native player or FFmpeg does not match the expected hash');
  }
  await promisify(execFile)(host, ['--check-runtime'], { windowsHide: true, timeout: 8000, maxBuffer: 4096 });
  const secret = randomBytes(24).toString('hex');
  const get = async (path, signal) => {
    const response = await fetch(origin + path, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    });
    if (!response.ok) throw new Error('Camera Hub unavailable');
    return response.json();
  };
  const broker = archiveBroker({
    origin,
    secret,
    async allowedCamera(camera, signal) {
      const [{ cameras }, { devices }] = await Promise.all([
        get('/api/cameras', signal),
        get('/api/device-capabilities', signal),
      ]);
      const id = cameras.find(item => item.layoutId === camera)?.id;
      return devices.some(item => item.id === id && item.archiveLocalPilot === true);
    },
    launch(options) {
      return playArchive({
        ...options,
        host,
        ffmpeg,
        port: cameraPort,
        container: 'mkv',
        input: 'http',
        budget: 310000,
        windows: 16,
        includeRecovery: true,
        browserHandoff: true,
      });
    },
  });
  broker.server.listen(brokerPort, '127.0.0.1');
  await once(broker.server, 'listening');
  process.once('SIGINT', () => void broker.stop());
  process.once('SIGTERM', () => void broker.stop());
  console.log('HomeHub LibVLC | קוד צימוד למחשב זה בלבד. החלון הזה צריך להישאר פתוח.');
  console.log('Camera Hub ' + origin + ' | broker 127.0.0.1:' + brokerPort);
  console.log(secret);
} catch {
  console.error(
    'HomeHub LibVLC could not start. Check the optional player files, official VLC 3.0.24 x64, verified FFmpeg, and local port.',
  );
  process.exitCode = 1;
}
