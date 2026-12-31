import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { open, readFile, stat, type FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { conflictLines } from './address-conflicts.mts';
import { DeviceError, errorStatuses, workerCleanupMs, workerErrors } from './device-protocol.mts';

export const executable = fileURLToPath(new URL('./local/camera-device.exe', import.meta.url));
export const config = process.env.CAMERA_GO2RTC_CONFIG || 'C:/go2rtc_win64/go2rtc.yaml';

// What the native program is told about one lens. The other fields go to it unread.
export interface ToolTarget {
  did?: string;
  model?: string;
  host?: string;
  lens?: string;
  connect?: string | undefined;
  xiaomiRecord?: unknown;
  xiaomiAccount?: string;
}

interface BuildCheck {
  build: Record<string, unknown> | null;
  verified: boolean;
  stamp: string | null;
}

const manifestPath = new URL('./local/camera-device.json', import.meta.url);
const buildLockPath = new URL('./local/camera-device.build.lock', import.meta.url);
const buildPin = await readFile(new URL('./build/bridge-source.json', import.meta.url), 'utf8')
  .then(JSON.parse)
  .catch(() => null);
let manifestStamp: string | undefined;
let manifestCheck: Promise<BuildCheck> | undefined;

const unavailableBuild: BuildCheck = { build: null, verified: false, stamp: null };
async function buildStamp() {
  const [binary, manifest] = await Promise.all(
    [executable, manifestPath].map(path => stat(path, { bigint: true }).catch(() => null)),
  );
  if (!binary?.isFile() || !manifest?.isFile() || manifest.size > 8192n) return null;
  return [binary, manifest]
    .map(file => [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':'))
    .join(':');
}

export async function verifyBuild(): Promise<BuildCheck> {
  const stamp = await buildStamp();
  if (!stamp) return unavailableBuild;
  if (manifestStamp !== stamp) {
    manifestStamp = stamp;
    manifestCheck = (async () => {
      const data = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''));
      if (
        !/^[a-f0-9]{64}$/.test(data.sha256) ||
        !/^[a-f0-9]{40}$/.test(data.bridgeRevision) ||
        !/^go1\.\d+(?:\.\d+)? windows\/(?:amd64|arm64|386)$/.test(data.go)
      )
        return unavailableBuild;
      const build = {
        sha256: data.sha256,
        go: data.go,
        bridgeRevision: data.bridgeRevision,
        go2rtcLibrary: data.go2rtcLibrary,
        bridgeBackportRevision: data.bridgeBackportRevision,
        baseVersion: buildPin?.baseVersion,
        backportVersion: buildPin?.backportVersion,
      };
      const hash = createHash('sha256');
      for await (const part of createReadStream(executable)) hash.update(part);
      if ((await buildStamp()) !== stamp) return unavailableBuild;
      return {
        build,
        stamp,
        verified:
          hash.digest('hex') === data.sha256 &&
          data.bridgeRevision === buildPin?.revision &&
          data.bridgeSourceSha256 === buildPin?.internalSha256 &&
          data.go2rtcLibrary === buildPin?.go2rtc &&
          data.bridgeBackportRevision === buildPin?.backportRevision,
      };
    })().catch(() => unavailableBuild);
  }
  return manifestCheck!;
}

interface CameraWorker extends ChildProcessWithoutNullStreams {
  xiaomiAccount?: string | undefined;
  stopCameraTool: () => void;
}
const workers = new Set<CameraWorker>();

const operationTimeouts = {
  inventory: 4000,
  locate: 15000,
  step: 10000,
  catalog: 53000,
  session: 15000,
  sharedLive: 15000,
  cameraPower: 20000,
  cameraSettings: 25000,
  cameraPositions: 15000,
  cameraEvents: 14000,
  cameraEventImage: 14000,
  xiaomiStatus: 4000,
  xiaomiDiscovery: 30000,
  xiaomiImport: 30000,
  xiaomiRefresh: 30000,
  xiaomiEnrollment: 120000,
  xiaomiLogout: 5000,
};
export type ToolOperation = keyof typeof operationTimeouts;

export async function startTool(target: ToolTarget, operation: ToolOperation, extra: object, abort: AbortSignal) {
  const timeoutMs = operationTimeouts[operation];
  let lock: FileHandle | null | undefined;
  let worker: CameraWorker;
  let signal: AbortSignal;
  try {
    abort.throwIfAborted();
    // A packaged release directory is immutable. In a development checkout,
    // the Windows builder holds this same file exclusively during publication.
    lock = await open(buildLockPath, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw new DeviceError('unverifiedBuild', 503);
      return null;
    });
    const build = await verifyBuild();
    if (!build.verified || (await buildStamp()) !== build.stamp) throw new DeviceError('unverifiedBuild', 503);
    abort.throwIfAborted();
    signal =
      operation === 'session' || operation === 'sharedLive'
        ? abort
        : AbortSignal.any([abort, AbortSignal.timeout(timeoutMs + 300)]);
    const { CAMERA_ARCHIVE_LONG_NATIVE_TOKEN: _nativeToken, ...workerEnvironment } = process.env;
    worker = spawn(executable, [], {
      env: {
        ...workerEnvironment,
        CAMERA_GO2RTC_CONFIG: config,
        CAMERA_DATA_DIR: process.env.CAMERA_DATA_DIR || fileURLToPath(new URL('./local/', import.meta.url)),
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as CameraWorker;
  } finally {
    // The native process has loaded its image before spawn returns. Keep a
    // rejection handler attached if closing the read lock completes later.
    if (lock) void lock.close().catch(() => {});
  }
  workers.add(worker);
  worker.xiaomiAccount = target.xiaomiAccount;
  let stopping = false;
  let stopTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopping || worker.exitCode !== null || worker.signalCode !== null) return;
    stopping = true;
    worker.stdin.end();
    stopTimer = setTimeout(() => worker.kill(), workerCleanupMs).unref();
  };
  const done = new Promise<Error | null>(resolve => {
    let problem = '';
    let error: Error | undefined;
    worker.on('error', err => {
      error = err;
    });
    worker.stdin.on('error', () => {});
    const readConflicts = conflictLines();
    worker.stderr.on('data', bytes => {
      readConflicts(bytes);
      if (problem.length < 2048) problem += bytes.toString();
    });
    worker.on('close', code => {
      clearTimeout(stopTimer);
      signal.removeEventListener('abort', stop);
      workers.delete(worker);
      if (error) return resolve(error);
      let failure: DeviceError | undefined;
      for (const line of problem.split('\n')) {
        try {
          const kind = JSON.parse(line).error;
          if (workerErrors.has(kind)) failure = new DeviceError(kind, errorStatuses[kind]);
        } catch {
          // Only known error codes leave the worker.
        }
      }
      if (signal.aborted)
        return resolve(
          signal.reason?.name === 'TimeoutError'
            ? (failure ?? new DeviceError('timedOut', 504))
            : new DeviceError('cameraCancelled', 499),
        );
      resolve(code === 0 ? null : (failure ?? new DeviceError('cameraUnavailable')));
    });
  });
  const { did, model, host, lens, connect, xiaomiRecord } = target;
  const command =
    JSON.stringify({ ...extra, operation, did, model, host, lens, connect, xiaomiRecord, managed: true, timeoutMs }) +
    '\n';
  worker.stdin.write(command);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  worker.stopCameraTool = stop;
  return { worker, done, stop };
}

export async function runTool(target: ToolTarget, operation: ToolOperation, extra: object, abort: AbortSignal) {
  const { worker, done, stop } = await startTool(target, operation, extra, abort);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const bytes of worker.stdout) {
    length += bytes.length;
    if (length > 2 * 1024 * 1024) {
      stop();
      worker.stdout.resume();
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

export function stopWorkers(account?: string) {
  return Promise.all(
    [...workers]
      .filter(worker => !account || worker.xiaomiAccount === account)
      .map(worker => {
        const closed = once(worker, 'close');
        worker.stopCameraTool();
        return closed;
      }),
  );
}
