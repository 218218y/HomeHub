import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DeviceError, errorStatuses, workerErrors } from './device-protocol.mts';

export const executable = fileURLToPath(new URL('./local/camera-device.exe', import.meta.url));
export const config = process.env.CAMERA_GO2RTC_CONFIG || 'C:/go2rtc_win64/go2rtc.yaml';

const manifestPath = new URL('./local/camera-device.json', import.meta.url);
const buildPin = await readFile(new URL('./build/bridge-source.json', import.meta.url), 'utf8')
  .then(JSON.parse).catch(() => null);
let manifestStamp;
let manifestCheck;

export async function verifyBuild() {
  const [binary, manifest] = await Promise.all([executable, manifestPath].map(path => stat(path).catch(() => null)));
  if (!binary?.isFile() || !manifest?.isFile() || manifest.size > 8192) {
    return { build: null, verified: false };
  }
  const stamp = [binary, manifest].map(file => [file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':')).join(':');
  if (manifestStamp !== stamp) {
    manifestStamp = stamp;
    manifestCheck = (async () => {
      const data = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''));
      if (!/^[a-f0-9]{64}$/.test(data.sha256) || !/^[a-f0-9]{40}$/.test(data.bridgeRevision) ||
          !/^go1\.\d+(?:\.\d+)? windows\/(?:amd64|arm64|386)$/.test(data.go)) return { build: null, verified: false };
      const build = { sha256: data.sha256, go: data.go, bridgeRevision: data.bridgeRevision,
        go2rtcLibrary: data.go2rtcLibrary, bridgeBackportRevision: data.bridgeBackportRevision };
      const hash = createHash('sha256');
      for await (const part of createReadStream(executable)) hash.update(part);
      return { build, verified: hash.digest('hex') === data.sha256 && data.bridgeRevision === buildPin?.revision &&
        data.bridgeSourceSha256 === buildPin?.internalSha256 && data.go2rtcLibrary === buildPin?.go2rtc &&
        data.bridgeBackportRevision === buildPin?.backportRevision };
    })().catch(() => ({ build: null, verified: false }));
  }
  return manifestCheck;
}

const workers = new Set();

export function startTool(target, operation, extra, abort) {
  const timeout = operation === 'locate' ? 16000 : operation === 'step' ? 11000 : 55000;
  const signal = operation === 'session' ? undefined : AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const worker = spawn(executable, [], {
    env: { ...process.env, CAMERA_GO2RTC_CONFIG: config },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal,
  });
  workers.add(worker);
  const done = new Promise(resolve => {
    let problem = '';
    let error;
    worker.on('error', err => { error = err; });
    worker.stdin.on('error', () => {});
    worker.stderr.on('data', bytes => {
      if (problem.length < 2048) problem += bytes.toString();
    });
    worker.on('close', code => {
      workers.delete(worker);
      if (signal?.aborted) return resolve(new DeviceError('timedOut', 504));
      if (error) return resolve(error);
      let failure;
      for (const line of problem.split('\n')) {
        try {
          const kind = JSON.parse(line).error;
          if (workerErrors.has(kind)) failure = new DeviceError(kind, errorStatuses[kind]);
        } catch {
          // Only known error codes leave the worker.
        }
      }
      resolve(code === 0 ? null : failure ?? new DeviceError('cameraUnavailable'));
    });
  });
  const { did, model, host, lens, connect } = target;
  const command = JSON.stringify({ operation, did, model, host, lens, connect, ...extra }) + '\n';
  if (operation === 'session') worker.stdin.write(command);
  else worker.stdin.end(command);
  return { worker, done };
}

export async function runTool(target, operation, extra, abort) {
  const { worker, done } = startTool(target, operation, extra, abort);
  const chunks = [];
  let length = 0;
  for await (const bytes of worker.stdout) {
    length += bytes.length;
    if (length > 2 * 1024 * 1024) {
      worker.kill();
      await done;
      throw new DeviceError('archiveUnavailable');
    }
    chunks.push(bytes);
  }
  const error = await done;
  if (error) throw error;
  return Buffer.concat(chunks);
}

export const activeWorkers = () => workers.size;

export function stopWorkers() {
  return Promise.all([...workers].map(worker => {
    const closed = once(worker, 'close');
    worker.kill();
    return closed;
  }));
}
