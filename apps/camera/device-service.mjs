import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectDeviceSession } from './device-session.mjs';
import { archiveFiles, archiveReport, coversClip, probeArchiveFile } from './archive-files.mjs';
import { addressKey, applyCameraAddress, cameraAddresses, privateAddress } from './camera-addresses.mjs';
import { addressRecovery, classifyAddressRecovery, reconcileAddress } from './address-recovery.mjs';
import { dataDirectory } from './runtime-paths.mjs';

const executable = fileURLToPath(new URL('./local/camera-device.exe', import.meta.url));
const config = process.env.CAMERA_GO2RTC_CONFIG || 'C:/go2rtc_win64/go2rtc.yaml';
const timeZone = 'Asia/Jerusalem';
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const directions = new Set(['up', 'down', 'left', 'right']);
const workerErrors = new Set(['invalidRequest', 'invalidCamera', 'profileUnavailable', 'profileSignIn',
  'cameraUnavailable', 'unsupported', 'cameraBusy', 'archiveUnavailable', 'clipMissing', 'clipIncomplete', 'sessionExpired', 'timedOut',
  'addressLookupFailed', 'clipTooLarge']);
const errorStatuses = { cameraBusy: 409, clipMissing: 404, sessionExpired: 410, timedOut: 504, clipTooLarge: 413 };
const mediaQueueLimit = 16 * 1024 * 1024;
const catalogLifetime = 15 * 60 * 1000;
const groupKey = randomBytes(32);

class DeviceError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}

let sourceCatalog;
let sourceRevision;
let retryInventoryAt = 0;
const emptySources = new Map();

async function cameraInventory() {
  const [binary, settings] = await Promise.all([executable, config].map(path => stat(path).catch(() => null)));
  if (!binary?.isFile()) return { sources: emptySources, executable: false, issue: 'missingExecutable' };
  if (!settings?.isFile()) return { sources: emptySources, executable: null, issue: 'missingConfiguration' };
  const revision = [binary, settings].map(file => [file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':')).join(':');
  if (sourceRevision !== revision || retryInventoryAt && retryInventoryAt <= Date.now()) {
    sourceRevision = revision;
    retryInventoryAt = 0;
    sourceCatalog = runTool({}, 'inventory', {}, AbortSignal.timeout(4000))
      .then(bytes => {
        const inventory = JSON.parse(bytes);
        if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error('Invalid inventory');
        return { sources: new Map(Object.entries(inventory)), executable: true };
      })
      .catch(error => {
        if (sourceRevision === revision) retryInventoryAt = Date.now() + 5000;
        const profile = error.message === 'profileUnavailable';
        return { sources: emptySources, executable: profile ? true : null, issue: profile
          ? 'invalidConfiguration' : 'inventoryUnavailable' };
      });
  }
  return sourceCatalog;
}

async function configuredCameras() { return (await cameraInventory()).sources; }

const manifestPath = new URL('./local/camera-device.json', import.meta.url);
const buildPin = await readFile(new URL('./build/bridge-source.json', import.meta.url), 'utf8')
  .then(JSON.parse).catch(() => null);
let manifestStamp;
let manifestCheck;

async function verifyBuild() {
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
      const build = { sha256: data.sha256, go: data.go, bridgeRevision: data.bridgeRevision };
      const hash = createHash('sha256');
      for await (const part of createReadStream(executable)) hash.update(part);
      return { build, verified: hash.digest('hex') === data.sha256 && data.bridgeRevision === buildPin?.revision &&
        data.bridgeSourceSha256 === buildPin?.internalSha256 };
    })().catch(() => ({ build: null, verified: false }));
  }
  return manifestCheck;
}

function targetFor(source) {
  if (!source) return null;
  const { did } = source;
  return {
    ...source,
    group: createHmac('sha256', groupKey).update(did).digest('hex').slice(0, 24),
    direct: source.recordings === true,
  };
}

async function input(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new DeviceError('invalidRequest', 415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 1024) throw new DeviceError('invalidRequest', 400);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new DeviceError('invalidRequest', 400);
  }
}

const workers = new Set();

function startTool(target, operation, extra, abort, onReport) {
  const timeout = operation === 'play' ? Math.max(extra.duration + 24, 85) * 1000
    : operation === 'locate' ? 16000 : operation === 'step' ? 11000 : 55000;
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
        const report = onReport && archiveReport(line);
        if (report) onReport(report);
        else {
          try {
            const kind = JSON.parse(line).error;
            if (workerErrors.has(kind)) failure = new DeviceError(kind, errorStatuses[kind]);
          } catch {
            // Only known error codes leave the worker.
          }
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

const videoType = /^video\/mp4(?:; codecs="[\w., -]+")?$/i;

async function runTool(target, operation, extra, abort) {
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

async function streamClip(target, start, duration, receive, signal, onReport) {
  const { worker, done } = startTool(target, 'play', { start, duration }, signal, onReport);
  let prefix = Buffer.alloc(0);
  let length = 0;
  try {
    for await (let bytes of worker.stdout) {
      if (prefix !== undefined) {
        prefix = Buffer.concat([prefix, bytes]);
        const newline = prefix.indexOf(10);
        if (newline === -1 && prefix.length < 128) continue;
        const type = prefix.toString('ascii', 0, newline).trim();
        if (newline === -1) throw new DeviceError('clipIncomplete');
        await receive('F', Buffer.from(type));
        bytes = prefix.subarray(newline + 1);
        prefix = undefined;
      }
      length += bytes.length;
      if (bytes.length) await receive('M', bytes);
    }
    const error = await done;
    if (error) throw error;
    if (prefix !== undefined || !length) throw new DeviceError('clipIncomplete');
  } finally {
    if (worker.exitCode === null) worker.kill();
    await done;
  }
}

function archiveOutput(res, headers, framed, receipt) {
  let offset = '0';
  let format;
  function packet(kind, bytes = Buffer.alloc(0)) {
    const prefix = Buffer.alloc(5);
    prefix[0] = kind.charCodeAt(0);
    prefix.writeUInt32BE(bytes.length, 1);
    res.cork();
    const written = res.write(prefix);
    const body = !bytes.length || res.write(bytes);
    res.uncork();
    return written && body;
  }
  return {
    response: res,
    get offset() { return offset; },
    get type() { return format; },
    format(line, requestedEnd) {
      const [type, firstFrame = '0', declaredEnd, speed] = line.split('\t');
      if (!videoType.test(type) || res.headersSent) throw new DeviceError('clipIncomplete');
      format = type;
      offset = /^\d{1,6}$/.test(firstFrame) ? firstFrame : '0';
      const runEnd = /^\d{1,10}$/.test(declaredEnd ?? '') && Number(declaredEnd) <= requestedEnd ? declaredEnd : null;
      const timing = { ...headers, 'X-Camera-Start-Offset': offset,
        ...(/^(4|16)$/.test(speed) ? { 'X-Camera-Media-Speed': speed } : {}),
        ...(runEnd ? { 'X-Camera-Run-End': runEnd } : {}) };
      res.writeHead(200, framed ? { ...timing, 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type }
        : { ...timing, 'Content-Type': type });
      res.flushHeaders();
    },
    media(bytes) {
      if (!bytes.length) return true;
      return framed ? packet('M', bytes) : res.write(bytes);
    },
    report(value) {
      if (framed && value && res.headersSent && !res.destroyed) packet('A', Buffer.from(JSON.stringify(value)));
    },
    end(error, next, downloadable) {
      if (res.destroyed || res.writableEnded) return;
      if (framed) {
        if (error) packet('E', Buffer.from(error));
        else {
          if (downloadable && receipt) packet('D');
          packet('X', next ? Buffer.from(String(next)) : undefined);
        }
      }
      res.end();
    },
  };
}

function archiveRun(index, clip) {
  const following = [];
  let end = clip.start + clip.duration;
  if (clip.duration > 300) return { following, end };
  const position = index.ordered.findIndex(entry => entry.start === clip.start);
  for (let i = position + 1; i < index.ordered.length; i++) {
    const next = index.ordered[i];
    const nextEnd = next.start + next.duration;
    // Start times and clip lengths are integer seconds in the card index.
    if (Math.abs(next.start - end) > 1 || nextEnd <= end || nextEnd - clip.start > 300) break;
    following.push(next);
    end = nextEnd;
  }
  return { following, end };
}

async function writeMedia(res, req, files, entry, start, name, headers, download, signal) {
  let from = 0;
  let to = entry.bytes - 1;
  const range = req.headers.range;
  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (match?.[1]) {
      from = Number(match[1]);
      to = match[2] ? Math.min(to, Number(match[2])) : to;
    } else if (match?.[2] && Number(match[2]) > 0) {
      from = Math.max(entry.bytes - Number(match[2]), 0);
    } else from = entry.bytes;
    if (from >= entry.bytes || to < from) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + entry.bytes }).end();
      return;
    }
  }
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' })
    .format(new Date(start * 1000)).replaceAll(':', '-').replace(' ', '_');
  const title = Array.from(name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')).slice(0, 80).join('').toWellFormed();
  const filename = encodeURIComponent(title + '_' + stamp + '.mp4').replaceAll("'", '%27');
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Type': download ? 'video/mp4' : entry.type,
    'Accept-Ranges': 'bytes',
    'Content-Length': to - from + 1,
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="camera-' + start + '.mp4"; filename*=UTF-8\'\'' + filename,
    'X-Camera-Start-Offset': entry.offset,
    'X-Camera-Download': '1',
    ...(range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + entry.bytes }),
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(files.read(entry, from, to), res, { signal });
}

export function createDeviceService({ streams, updateSource, cameraId, send, headers, origin }) {
  const busy = new Map();
  const sessions = new Map();
  const live = new Map();
  const motorTimes = new Map();
  const recentErrors = [];
  const addressAttempts = new Map();
  const addressProjection = new Map();
  const recovery = addressRecovery(dataDirectory);
  const recoveryAttempts = new Map();
  const addresses = cameraAddresses(dataDirectory);
  const indexes = new Map();
  const archiveQueue = new Map();
  let archiveTurns = 0;
  const files = archiveFiles(fileURLToPath(new URL('archive-cache/', dataDirectory)));

  function keepIndex(key, index) {
    clearTimeout(index.timer);
    index.expires = Date.now() + catalogLifetime;
    index.timer = setTimeout(() => {
      if (indexes.get(key) === index) indexes.delete(key);
    }, catalogLifetime).unref();
  }

  async function archiveTurn(group, signal, task) {
    signal.throwIfAborted();
    const queue = archiveQueue.get(group) ?? [];
    if (queue.length >= 3 || archiveTurns >= 12) throw new DeviceError('cameraBusy', 429);
    const { promise, resolve, reject } = Promise.withResolvers();
    const advance = () => {
      const head = queue[0];
      if (head) head();
      else archiveQueue.delete(group);
    };
    const cancel = () => {
      queue.splice(queue.indexOf(run), 1);
      archiveTurns--;
      reject(signal.reason);
    };
    const run = () => {
      signal.removeEventListener('abort', cancel);
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return task();
      }).then(resolve, reject).finally(() => {
        queue.shift();
        archiveTurns--;
        advance();
      });
    };
    archiveQueue.set(group, queue);
    archiveTurns++;
    queue.push(run);
    if (queue.length === 1) run();
    else signal.addEventListener('abort', cancel, { once: true });
    return promise;
  }

  async function readClip(target, id, owner, clip, fields, signal, receive, onReport, drain) {
    const current = sessions.get(target.group);
    if (current?.id === id && current.owner === owner && !current.closing) {
      const { speed } = fields;
      // Delayed frames from another scan mode would share the same clock.
      if (current.archiveSpeed !== undefined && (current.archiveSpeed !== speed ||
          (speed > 1 && current.archiveInterrupted))) throw new DeviceError('sessionExpired', 410);
      current.archiveSpeed = speed;
      try {
        return await current.command('play', { start: clip.start, duration: clip.duration, ...fields }, signal, (kind, part) => {
          if (kind === 'A') onReport(archiveReport(part));
          else receive(kind, part);
        });
      } finally {
        current.archiveInterrupted = signal.aborted;
      }
    }
    if (owner) throw new DeviceError('sessionExpired', 410);
    return exclusive(target, signal, async () => {
      await waitCamera(target.did, signal);
      await streamClip(target, clip.start, clip.duration, async (kind, part) => {
        if (receive(kind, part) === false) await drain();
      }, signal, onReport);
    });
  }

  async function saveCapture(capture, clip, format, offset, report, signal) {
    if (!capture) return false;
    return capture.commit({ type: format, offset }, async file => {
      signal.throwIfAborted();
      if (report) return coversClip(clip, report) && Number(offset) === report.firstMs;
      if (format !== 'video/mp4') return false;
      const evidence = await probeArchiveFile(file, signal);
      signal.throwIfAborted();
      return evidence && coversClip(clip, { ...evidence, start: clip.start, speed: 1, reason: 'finished',
        audioSeen: evidence.audioMs !== null });
    });
  }

  function writeVideo(response, kind, bytes) {
    if (kind === 'F') {
      const type = bytes.toString('ascii');
      if (!videoType.test(type) || response.headersSent) throw new DeviceError('clipIncomplete');
      response.writeHead(200, { ...headers, 'Content-Type': type });
      response.flushHeaders();
    } else if (kind === 'M' && response.headersSent) {
      if (response.writableLength > mediaQueueLimit || response.destroyed) throw new DeviceError('cameraUnavailable');
      response.write(bytes);
    }
  }

  async function startSession(target, id, owner, res, signal, review) {
    await exclusive(target, signal, async () => {
      await waitCamera(target.did, signal);
      signal.throwIfAborted();
      const { worker, done } = startTool(target, 'session', { review }, signal);
      const requests = new Map();
      let stopping = false;
      let shutdown;
      let reviewIdle;
      function resetReviewIdle() {
        if (!review) return;
        clearTimeout(reviewIdle);
        reviewIdle = setTimeout(() => shutdown(), 30000).unref();
      }
      const transport = connectDeviceSession(worker, (kind, commandId, bytes) => {
        if (!commandId) {
          if (!stopping) {
            try {
              if (review && kind === 'J' && !res.headersSent) {
                res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
                res.flushHeaders();
                resetReviewIdle();
              } else if (!review) writeVideo(res, kind, bytes);
            }
            catch { shutdown(); }
          }
          return;
        }
        requests.get(commandId)?.(kind, bytes);
      }, () => {
        shutdown();
        void done.then(error => {
          const code = error instanceof DeviceError && workerErrors.has(error.message) ? error.message : 'sessionExpired';
          for (const request of requests.values()) request('E', Buffer.from(code));
        });
      });
      let readyTimedOut = false;
      const readyDeadline = setTimeout(() => {
        if (!res.headersSent) {
          readyTimedOut = true;
          shutdown();
        }
      }, 8500).unref();
      shutdown = () => {
        clearTimeout(readyDeadline);
        clearTimeout(reviewIdle);
        signal.removeEventListener('abort', shutdown);
        if (!stopping && worker.exitCode === null) transport.stop();
        stopping = true;
      };
      signal.addEventListener('abort', shutdown, { once: true });
      sessions.set(target.group, {
        id, owner, signal,
        archiveSpeed: undefined,
        archiveInterrupted: false,
        get closing() { return stopping || signal.aborted; },
        command(operation, fields, signal, onData) {
          return new Promise((resolve, reject) => {
            if (stopping) return reject(new DeviceError('sessionExpired', 410));
            signal.throwIfAborted();
            clearTimeout(reviewIdle);
            const commandId = transport.command(operation, fields);
            let cancelling;
            const complete = (err, value) => {
              clearTimeout(timeout);
              requests.delete(commandId);
              signal.removeEventListener('abort', onAbort);
              if (!stopping) resetReviewIdle();
              if (err) reject(err);
              else resolve(value);
            };
            const cancel = error => {
              if (operation !== 'play') {
                // The camera cannot cancel a catalogue read. Release the
                // command lane only once it replies or its session is closed.
                if (operation === 'catalog') shutdown();
                return complete(error);
              }
              if (cancelling) return;
              cancelling = error;
              transport.command('cancel', {}, commandId);
              clearTimeout(timeout);
              timeout = setTimeout(() => {
                shutdown();
                // Worker exit also settles this command. A new request
                // cannot overlap the cancelled transfer during shutdown.
              }, 5200).unref();
            };
            const onAbort = () => cancel(new DeviceError('timedOut', 504));
            const last = fields.following?.at(-1);
            const window = last ? last.start + last.duration - fields.start : fields.duration;
            let timeout = setTimeout(onAbort, operation === 'play' ? (window + 25) * 1000
              : operation === 'catalog' ? 48000 : 4500).unref();
            if (operation !== 'catalog') signal.addEventListener('abort', onAbort, { once: true });
            requests.set(commandId, (kind, bytes) => {
              try {
                if (cancelling) {
                  if (kind === 'E' || kind === 'X') complete(cancelling);
                  return;
                }
                if (kind === 'J') complete(null, JSON.parse(bytes));
                else if (kind === 'X') complete(null, /^\d{1,10}$/.test(bytes.toString('ascii')) ? Number(bytes) : undefined);
                else if (kind === 'E') {
                  const error = bytes.toString('ascii');
                  const code = workerErrors.has(error) ? error : 'cameraUnavailable';
                  complete(new DeviceError(code, errorStatuses[code]));
                } else onData?.(kind, bytes);
              } catch (error) {
                if (operation === 'play') cancel(error);
                else complete(error);
              }
            });
          });
        },
      });
      try {
        const error = await done;
        if (readyTimedOut) throw new DeviceError('timedOut', 504);
        if (error) throw error;
        if (!signal.aborted) throw new DeviceError('cameraUnavailable');
      } finally {
        sessions.delete(target.group);
      }
    }, { owner, review });
  }

  async function exclusive(target, signal, task, session) {
    const started = Date.now();
    const deadline = started + 2800;
    let other;
    while ((other = busy.get(target.group))) {
      let until = deadline;
      let conflict = 'cameraBusy';
      if (other.session && !other.signal.aborted && !sessions.get(target.group)?.closing) {
        conflict = other.session.review ? 'archiveInUse' : 'cameraInUse';
        if (session?.owner !== other.session.owner) {
          // An archive request may reach the server just before the live
          // view's close notification arrives from the other browser tab.
          if (!session?.review || other.session.review) throw new DeviceError(conflict, 409);
          until = started + 850;
        }
      }
      const remaining = until - Date.now();
      if (remaining <= 0) throw new DeviceError(conflict, 409);
      await Promise.race([other.released, delay(remaining, undefined, { signal, ref: false })]);
    }
    signal.throwIfAborted();
    const { resolve, promise: released } = Promise.withResolvers();
    busy.set(target.group, { session, signal, released });
    try { return await task(); }
    finally {
      busy.delete(target.group);
      resolve();
    }
  }

  async function settleAddress(target, configured) {
    const key = addressKey(target);
    const records = await recovery.load().catch(() => null);
    if (!records) return false;
    const entry = records[key];
    if (!entry) return true;
    const { group, did } = target;
    const recent = recoveryAttempts.get(key);
    if (recent?.running) return recent.running;
    if (busy.has(group) || addressProjection.has(group) || live.has(did) || Date.now() < (recent?.retryAt ?? 0)) return false;
    const attempt = { running: (async () => {
      if (await addresses.issue()) return false;
      const selected = (await addresses.get(target)) ?? target.host;
      if (!await reconcileAddress(entry, target, selected, configured, streams, updateSource)) return false;
      await recovery.finish(key);
      return true;
    })().catch(() => false).then(restored => {
      if (restored) recoveryAttempts.delete(key);
      else recoveryAttempts.set(key, { retryAt: Date.now() + 5000 });
      return restored;
    }) };
    recoveryAttempts.set(key, attempt);
    return attempt.running;
  }

  async function addressFailure(target) {
    const records = await recovery.load().catch(() => null);
    return !records || records[addressKey(target)]
      ? new DeviceError('addressRecoveryPending', 503) : new DeviceError('addressLookupFailed');
  }

  async function holdLive(name) {
    const configured = await configuredCameras();
    const source = configured.get(name);
    if (!source) return () => {};
    const { did } = source;
    const target = targetFor(source);
    const host = source.singleSource && await addresses.get(source);
    if (!addressProjection.has(target.group) && !await settleAddress(target, configured)) throw new DeviceError('addressRecoveryPending', 503);
    if (busy.has(target.group)) return null;
    live.set(did, (live.get(did) ?? 0) + 1);
    const release = () => {
      const left = (live.get(did) ?? 1) - 1;
      if (left) live.set(did, left);
      else live.delete(did);
    };
    try {
      if (host) {
        let update = addressProjection.get(target.group);
        if (!update) {
          update = streams().then(state => applyCameraAddress(configured, state, target, host, source.host, updateSource, streams,
            undefined, recovery.transaction(target, host, host)))
            .catch(async () => { throw await addressFailure(target); })
            .finally(() => addressProjection.delete(target.group));
          addressProjection.set(target.group, update);
        }
        await update;
      }
      return release;
    } catch (error) {
      release();
      if (error instanceof DeviceError) throw error;
      throw new DeviceError('cameraUnavailable');
    }
  }

  async function waitCamera(did, signal) {
    const configured = await configuredCameras();
    const deadline = performance.now() + 2300;
    for (;;) {
      signal.throwIfAborted();
      const active = live.has(did) || Object.entries(await streams()).some(([name, stream]) =>
        stream.consumers?.length && configured.get(name)?.did === did);
      if (!active) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new DeviceError('cameraInUse', 409);
      await delay(Math.min(230, remaining), undefined, { signal });
    }
  }

  async function handle(req, res, url) {
    const handler = url.pathname.match(/^\/api\/(?:device-capabilities|devices\/([a-f0-9]{24})\/(step|archive|session|locate)(?:\/(\d{1,10}))?)$/);
    if (!handler) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    let output;
    try {
      const [, id, action, startText] = handler;
      const download = action === 'archive' && startText !== undefined && url.searchParams.get('download') === '1';
      const prepare = download && req.method === 'POST';
      if (action === 'step' || action === 'locate') {
        if (req.method !== 'POST' || req.headers.origin !== origin ||
            req.headers['x-camera-action'] !== action) throw new DeviceError('invalidRequest', 403);
      } else if (prepare) {
        if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'download') {
          throw new DeviceError('invalidRequest', 403);
        }
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
      } else if (!(req.method === 'GET' || req.method === 'HEAD')) {
        throw new DeviceError('invalidRequest', 405);
      }
      const [{ sources: configured, issue }, inventory] = await Promise.all([cameraInventory(), streams()]);
      if (!id) {
        const pending = await recovery.load().catch(() => null);
        const devices = Object.keys(inventory).flatMap(name => {
          const target = targetFor(configured.get(name));
          if (!target) return [];
          const { group, recordings, move, direct, singleSource } = target;
          const addressStatus = !pending ? 'unknown' : pending[addressKey(target)] ? 'recovering' : 'ready';
          return [{ id: cameraId(name), group, recordings, move, direct, locate: singleSource === true, addressStatus }];
        });
        json({ devices, inventoryAvailable: !issue });
        return true;
      }
      const name = Object.keys(inventory).find(name => cameraId(name) === id);
      const target = targetFor(configured.get(name));
      if (!target || !(action === 'step' ? target.move : action === 'session' ? target.direct
        : action === 'locate' ? target.singleSource : target.recordings)) {
        throw new DeviceError('unsupported', 404);
      }
      if (!await settleAddress(target, configured)) throw new DeviceError('addressRecoveryPending', 503);
      if (target.singleSource) target.connect = await addresses.get(target);
      if (action === 'locate') {
        const issue = await addresses.issue();
        if (issue) throw new DeviceError(issue, 409);
        if (startText !== undefined || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
        if (Date.now() - (addressAttempts.get(target.group) ?? 0) < 60000) throw new DeviceError('cameraBusy', 429);
        const result = await exclusive(target, abort.signal, async () => {
          await waitCamera(target.did, abort.signal);
          addressAttempts.set(target.group, Date.now());
          const { host } = JSON.parse(await runTool(target, 'locate', {}, abort.signal));
          if (!privateAddress(host)) throw new DeviceError('addressLookupFailed');
          const currentSources = await streams();
          const moved = host !== (target.connect || target.host);
          try {
            const updated = await applyCameraAddress(configured, currentSources, target, host, target.connect, updateSource, streams,
              moved ? () => addresses.save(target, host) : undefined,
              recovery.transaction(target, host, target.connect ?? target.host));
            return { changed: moved || updated };
          } catch { throw await addressFailure(target); }
        });
        json(result);
        return true;
      }
      const owner = url.searchParams.get('view');
      if (owner !== null && !/^[a-f0-9-]{36}$/.test(owner)) throw new DeviceError('invalidRequest', 400);
      if (action === 'session') {
        if (req.method !== 'GET' || startText !== undefined || !owner) throw new DeviceError('invalidRequest', 405);
        await startSession(target, id, owner, res, abort.signal, url.searchParams.get('mode') === 'archive');
        return true;
      }
      let active = sessions.get(target.group);
      for (let attempt = 0; action === 'step' && owner && !active && attempt < 10; attempt++) {
        await delay(150, undefined, { signal: abort.signal });
        active = sessions.get(target.group);
      }
      const session = active?.id === id && active.owner === owner ? active : undefined;
      if (action === 'step') {
        const body = await input(req);
        if (!body || !directions.has(body.direction)) throw new DeviceError('invalidRequest', 400);
        if (owner && !session) throw new DeviceError('cameraBusy', 409);
        if (Date.now() - (motorTimes.get(target.group) ?? 0) < 220) throw new DeviceError('cameraBusy', 429);
        motorTimes.set(target.group, Date.now());
        if (session) await session.command('step', { direction: body.direction }, abort.signal);
        else await exclusive(target, abort.signal, async () => {
          await waitCamera(target.did, abort.signal);
          await runTool(target, 'step', { direction: body.direction }, abort.signal);
        });
        json({ sent: true });
        return true;
      }

      const indexKey = target.group + ':' + target.lens;
      let index = indexes.get(indexKey);
      if (index?.expires <= Date.now()) {
        indexes.delete(indexKey);
        index = undefined;
      }
      if (startText !== undefined) {
        const start = Number(startText);
        const clip = index?.starts.get(start);
        if (!clip) throw new DeviceError('clipMissing', 404);
        keepIndex(indexKey, index);
        const key = indexKey + ':' + start + ':' + clip.duration;
        const cached = files.get(key);
        if (prepare) {
          const notify = value => {
            if (!res.destroyed) res.write(JSON.stringify(value) + '\n');
          };
          output = { end: error => {
            notify(error ? { error } : { ready: true });
            res.end();
          } };
          res.writeHead(200, { ...headers, 'Content-Type': 'application/x-ndjson' });
          if (!cached) notify({ phase: 'waiting' });
          if (!cached) await archiveTurn(target.group, abort.signal, async () => {
            if (files.get(key)) return;
            const capture = await files.begin(key);
            if (!capture) throw new DeviceError('archiveCapacity', 503);
            let format, report;
            let offset = '0', bytes = 0, last = 0;
            try {
              await readClip(target, id, owner, clip, { speed: 1, offset: 0 }, abort.signal, (kind, part) => {
                abort.signal.throwIfAborted();
                if (kind === 'F') {
                  [format, offset = '0'] = part.toString('ascii').split('\t');
                  if (!videoType.test(format) || !/^\d{1,6}$/.test(offset)) throw new DeviceError('clipIncomplete');
                } else if (kind === 'M' && format) {
                  capture.append(part);
                  bytes += part.length;
                  if (Date.now() - last >= 350) {
                    if (res.writableLength > 32768) throw new DeviceError('timedOut', 504);
                    notify({ phase: 'reading', bytes });
                    last = Date.now();
                  }
                }
              }, value => { report = value; });
              abort.signal.throwIfAborted();
              notify({ phase: 'verifying' });
              if (!await saveCapture(capture, clip, format, offset, report, abort.signal)) {
                throw new DeviceError('archiveUnverified', 422);
              }
            } finally {
              await capture.discard();
            }
          });
          if (!abort.signal.aborted) output.end();
          return true;
        }
        if (download) {
          if (!cached) throw new DeviceError('clipMissing', 404);
          await writeMedia(res, req, files, cached, start, name, headers, true, abort.signal);
          return true;
        }
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        const continuous = Boolean(owner) && url.searchParams.get('continuous') === '1' && url.searchParams.get('stream') === '1';
        const speedText = url.searchParams.get('speed') ?? '1';
        if (!/^(1|4|16)$/.test(speedText)) throw new DeviceError('invalidRequest', 400);
        const speed = owner ? Number(speedText) : 1;
        const offsetText = url.searchParams.get('offset') ?? '0';
        if (!/^\d{1,6}$/.test(offsetText) || Number(offsetText) >= clip.duration * 1000) {
          throw new DeviceError('invalidRequest', 400);
        }
        const offset = Number(offsetText);
        if (!continuous && cached) {
          await writeMedia(res, req, files, cached, start, name, headers, false, abort.signal);
          return true;
        }
        output = archiveOutput(res, headers, url.searchParams.get('stream') === '1', url.searchParams.get('receipt') === '1');
        await archiveTurn(target.group, abort.signal, async () => {
          abort.signal.throwIfAborted();
          const capture = speed === 1 && !continuous && !offset && !files.get(key) ? await files.begin(key) : null;
          const run = continuous ? archiveRun(index, clip) : null;
          let report;
          try {
            const continuation = await readClip(target, id, owner, clip, { offset, speed, following: run?.following },
              abort.signal, (kind, part) => {
                if (kind === 'F') { output.format(part.toString('ascii'), run?.end); return; }
                if (kind !== 'M') return;
                if (res.writableLength > mediaQueueLimit || res.destroyed) throw new DeviceError('cameraUnavailable');
                capture?.append(part);
                return output.media(part);
              }, value => { report = value; }, () => once(res, 'drain', { signal: abort.signal }));
            abort.signal.throwIfAborted();
            const downloadable = await saveCapture(capture, clip, output.type, output.offset, report, abort.signal);
            output.report(report);
            output.end(undefined, continuation, downloadable);
          } catch (error) {
            output.report(report);
            throw error;
          } finally {
            await capture?.discard();
          }
        });
        return true;
      }

      const refresh = url.searchParams.get('refresh') === '1';
      if (!index || refresh) {
        if (owner && !session) throw new DeviceError('sessionExpired', 410);
        index = await archiveTurn(target.group, abort.signal, async () => {
          const latest = indexes.get(indexKey);
          if (!refresh && latest?.expires > Date.now()) return latest;
          let entries;
          if (session && !session.closing) entries = await session.command('catalog', {}, abort.signal);
          else {
            if (owner) throw new DeviceError('sessionExpired', 410);
            entries = JSON.parse(await exclusive(target, abort.signal, async () => {
              await waitCamera(target.did, abort.signal);
              return runTool(target, 'catalog', {}, abort.signal);
            }));
          }
          const byDay = new Map();
          const starts = new Map();
          for (const clip of entries ?? []) {
            if (!Number.isSafeInteger(clip.start) || clip.start <= 0 || clip.start > 0xffffffff ||
                !Number.isInteger(clip.duration) || clip.duration <= 0 || clip.duration > 900 || starts.has(clip.start)) continue;
            const date = calendar.format(new Date(clip.start * 1000));
            if (!byDay.has(date)) byDay.set(date, []);
            const entry = { start: clip.start, duration: clip.duration, event: clip.event === true };
            starts.set(clip.start, entry);
            byDay.get(date).push(entry);
          }
          for (const day of byDay.values()) day.sort((a, b) => a.start - b.start);
          const days = [...byDay.keys()].sort().reverse();
          const eventDays = days.filter(day => byDay.get(day).some(clip => clip.event));
          clearTimeout(latest?.timer);
          const updated = { byDay, starts, days, eventDays, ordered: [...starts.values()].sort((a, b) => a.start - b.start) };
          indexes.set(indexKey, updated);
          keepIndex(indexKey, updated);
          return updated;
        });
      }
      if (abort.signal.aborted) return true;
      keepIndex(indexKey, index);
      const { days, eventDays } = index;
      const instant = url.searchParams.get('at');
      if (instant !== null && (!/^\d{1,10}$/.test(instant) || +instant <= 0 || +instant > 0xffffffff)) {
        throw new DeviceError('invalidRequest', 400);
      }
      const at = instant === null ? undefined : Number(instant);
      const date = at === undefined ? (url.searchParams.get('date') ?? days[0] ?? null)
        : calendar.format(new Date(at * 1000));
      const clips = index.byDay.get(date) ?? [];
      const preceding = date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
        ? new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10) : null;
      const previous = (index.byDay.get(preceding) ?? []).filter(clip =>
        calendar.format(new Date((clip.start + clip.duration - 1) * 1000)) === date);
      const dayClips = previous.length ? [...previous, ...clips] : clips;
      if (at === undefined) json({ timeZone, days, eventDays, date, clips: dayClips });
      else {
        const match = dayClips.findLast(clip => clip.start <= at && at < clip.start + clip.duration);
        const next = index.ordered.find(clip => clip.start > at);
        const previousEnd = index.ordered.findLast(clip => clip.start + clip.duration <= at);
        json({ timeZone, days, eventDays, date, clips: dayClips, match: match ?? null, next: next ?? null,
          previous: previousEnd ?? null });
      }
    } catch (error) {
      const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
      if (!abort.signal.aborted && (error.status ?? 502) >= 500) {
        recentErrors.push({ code, at: new Date().toISOString() });
        if (recentErrors.length > 12) recentErrors.shift();
      }
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        if (output) output.end(code);
        else res.end();
      } else if (!res.destroyed && !res.writableEnded) json({ error: code }, error instanceof DeviceError ? error.status : 502);
    }
    return true;
  }
  async function identities() {
    const sources = await configuredCameras();
    return new Map([...sources].map(([name, source]) => [name,
      'device-' + createHash('sha256').update(JSON.stringify([source.did, source.lens])).digest('hex').slice(0, 24)]));
  }

  async function health() {
    const [{ executable, sources, issue }, { build, verified }, addressSettingsIssue, records] =
      await Promise.all([cameraInventory(), verifyBuild(), addresses.issue(), recovery.load().catch(() => null)]);
    const recoveryState = records && !issue ? classifyAddressRecovery(records, sources) : null;
    if (recoveryState && process.env.HOMEHUB_PREFLIGHT !== '1') {
      for (const source of recoveryState.matched.values()) void settleAddress(targetFor(source), sources).catch(() => {});
    }
    return {
      available: !issue, executable, inventoryReadable: !issue, manifestVerified: verified, build,
      issue: issue ?? (verified ? null : 'unverifiedBuild'),
      addressSettingsIssue, addressRecoveryPending: records ? Object.keys(records).length : 0,
      addressRecoveryIssue: records ? null : 'addressRecoveryUnreadable',
      addressRecoveryOrphans: recoveryState?.orphans ?? null,
      sessions: sessions.size, processes: workers.size, cameraLeases: busy.size, archiveRequests: archiveTurns,
      configuredChannels: sources.size, liveClients: [...live.values()].reduce((sum, count) => sum + count, 0),
      recentSignInFailure: recentErrors.findLast(error => error.code === 'profileSignIn')?.at ?? null,
      recentErrors: [...recentErrors],
    };
  }

  async function drain() {
    const deadline = Date.now() + 8000;
    while ((workers.size || archiveTurns) && Date.now() < deadline) await delay(100);
    await Promise.all([...workers].map(worker => {
      const closed = once(worker, 'close');
      worker.kill();
      return closed;
    }));
  }

  return { handle, holdLive, identities, health, drain };
}
