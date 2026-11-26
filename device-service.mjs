import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectDeviceSession } from './device-session.mjs';
import { archiveFiles } from './archive-files.mjs';
import { cameraAddresses, privateAddress, replacementSource } from './camera-addresses.mjs';

const executable = fileURLToPath(new URL('./local/camera-device.exe', import.meta.url));
const config = process.env.CAMERA_GO2RTC_CONFIG || 'C:/go2rtc_win64/go2rtc.yaml';
const timeZone = 'Asia/Jerusalem';
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const directions = new Set(['up', 'down', 'left', 'right']);
const workerErrors = new Set(['invalidRequest', 'invalidCamera', 'profileUnavailable', 'profileSignIn',
  'cameraUnavailable', 'unsupported', 'cameraBusy', 'archiveUnavailable', 'clipMissing', 'clipIncomplete', 'sessionExpired', 'timedOut',
  'addressLookupFailed']);
const errorStatuses = { cameraBusy: 409, clipMissing: 404, sessionExpired: 410, timedOut: 504 };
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

async function configuredCameras() {
  const files = await Promise.all([stat(executable), stat(config)]).catch(() => null);
  if (!files) return new Map();
  const revision = files.map(file => file.mtimeMs).join(':');
  if (sourceRevision !== revision) {
    sourceRevision = revision;
    sourceCatalog = runTool({}, 'inventory', {}, AbortSignal.timeout(4000))
      .then(bytes => new Map(Object.entries(JSON.parse(bytes))))
      .catch(() => {
        if (sourceRevision === revision) sourceRevision = undefined;
        return new Map();
      });
  }
  return sourceCatalog;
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

function startTool(target, operation, extra, abort) {
  const timeout = operation === 'play' ? Math.max(extra.duration + 24, 85) * 1000
    : operation === 'locate' ? 16000 : operation === 'step' ? 11000 : 55000;
  const signal = operation === 'session' ? undefined : AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const worker = spawn(executable, [], {
    env: { ...process.env, CAMERA_GO2RTC_CONFIG: config },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal,
  });
  const done = new Promise(resolve => {
    let problem = '';
    let error;
    worker.on('error', err => { error = err; });
    worker.stdin.on('error', () => {});
    worker.stderr.on('data', bytes => {
      if (problem.length < 2048) problem += bytes.toString();
    });
    worker.on('close', code => {
      if (signal?.aborted) return resolve(new DeviceError('timedOut', 504));
      if (error) return resolve(error);
      if (code === 0) return resolve(null);
      try {
        const kind = JSON.parse(problem).error;
        if (workerErrors.has(kind)) return resolve(new DeviceError(kind, errorStatuses[kind]));
      } catch {
        // Only known error codes leave the worker.
      }
      return resolve(new DeviceError('cameraUnavailable'));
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

async function streamClip(target, start, duration, output, signal, capture) {
  const { worker, done } = startTool(target, 'play', { start, duration }, signal);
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
        output.format(type);
        bytes = prefix.subarray(newline + 1);
        prefix = undefined;
      }
      length += bytes.length;
      capture?.append(bytes);
      if (!output.media(bytes)) await once(output.response, 'drain', { signal });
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
  const addresses = cameraAddresses(new URL('./local/', import.meta.url));
  const indexes = new Map();
  const archiveQueue = new Map();
  const files = archiveFiles(fileURLToPath(new URL('./local/archive-cache/', import.meta.url)));

  function keepIndex(key, index) {
    clearTimeout(index.timer);
    index.expires = Date.now() + catalogLifetime;
    index.timer = setTimeout(() => {
      if (indexes.get(key) === index) indexes.delete(key);
    }, catalogLifetime).unref();
  }

  async function archiveTurn(group, signal, task) {
    const previous = archiveQueue.get(group);
    const current = (previous ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return task();
    });
    const settled = current.catch(() => {});
    archiveQueue.set(group, settled);
    try { return await current; }
    finally { if (archiveQueue.get(group) === settled) archiveQueue.delete(group); }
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

  async function holdLive(name) {
    const source = (await configuredCameras()).get(name);
    if (!source) return () => {};
    const { did } = source;
    const target = targetFor(source);
    const host = source.singleSource && await addresses.get(source);
    if (busy.has(target.group)) return null;
    live.set(did, (live.get(did) ?? 0) + 1);
    const release = () => {
      const left = (live.get(did) ?? 1) - 1;
      if (left) live.set(did, left);
      else live.delete(did);
    };
    try {
      if (host) {
        const replacement = replacementSource(source, (await streams())[name], host);
        if (replacement?.changed) await updateSource(name, replacement.url);
      }
      return release;
    } catch {
      release();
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
      if (action === 'step' || action === 'locate') {
        if (req.method !== 'POST' || req.headers.origin !== origin ||
            req.headers['x-camera-action'] !== action) throw new DeviceError('invalidRequest', 403);
      } else if (!(req.method === 'GET' || req.method === 'HEAD')) {
        throw new DeviceError('invalidRequest', 405);
      }
      const [configured, inventory] = await Promise.all([configuredCameras(), streams()]);
      if (!id) {
        const devices = Object.keys(inventory).flatMap(name => {
          const target = targetFor(configured.get(name));
          if (!target) return [];
          const { group, recordings, move, direct, singleSource } = target;
          return [{ id: cameraId(name), group, recordings, move, direct, locate: singleSource === true }];
        });
        json({ devices });
        return true;
      }
      const name = Object.keys(inventory).find(name => cameraId(name) === id);
      const target = targetFor(configured.get(name));
      if (!target || !(action === 'step' ? target.move : action === 'session' ? target.direct
        : action === 'locate' ? target.singleSource : target.recordings)) {
        throw new DeviceError('unsupported', 404);
      }
      if (target.singleSource) target.connect = await addresses.get(target);
      if (action === 'locate') {
        if (startText !== undefined || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
        if (Date.now() - (addressAttempts.get(target.group) ?? 0) < 60000) throw new DeviceError('cameraBusy', 429);
        const result = await exclusive(target, abort.signal, async () => {
          await waitCamera(target.did, abort.signal);
          addressAttempts.set(target.group, Date.now());
          const { host } = JSON.parse(await runTool(target, 'locate', {}, abort.signal));
          if (!privateAddress(host)) throw new DeviceError('addressLookupFailed');
          if (host === (target.connect || target.host)) return { changed: false };
          const currentSources = await streams();
          const replacements = [];
          for (const [channel, source] of configured) {
            if (source.did !== target.did || source.model !== target.model || source.host !== target.host || !source.singleSource) continue;
            const state = currentSources[channel];
            if (!state) continue;
            const replacement = replacementSource(source, state, host, target.connect);
            if (!replacement) throw new DeviceError('addressLookupFailed');
            if (replacement.changed) replacements.push({ channel, url: replacement.url, previous: state.producers[0].url });
          }
          if (!currentSources[name] || !replacements.length && !replacementSource(target, currentSources[name], host, target.connect)) {
            throw new DeviceError('addressLookupFailed');
          }
          const applied = [];
          try {
            for (const replacement of replacements) {
              await updateSource(replacement.channel, replacement.url);
              applied.push(replacement);
            }
            await addresses.save(target, host);
          } catch (error) {
            for (const entry of applied.reverse()) await updateSource(entry.channel, entry.previous).catch(() => {});
            throw error;
          }
          return { changed: true };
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
        const key = indexKey + ':' + start;
        const cached = files.get(key);
        if (url.searchParams.get('download') === '1') {
          if (!cached) throw new DeviceError('clipMissing', 404);
          await writeMedia(res, req, files, cached, start, name, headers, true, abort.signal);
          return true;
        }
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        const continuous = url.searchParams.get('continuous') === '1' && url.searchParams.get('stream') === '1';
        const speedText = url.searchParams.get('speed') ?? '1';
        if (!/^(1|4|16)$/.test(speedText)) throw new DeviceError('invalidRequest', 400);
        const speed = Number(speedText);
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
          const current = sessions.get(target.group);
          abort.signal.throwIfAborted();
          const capture = speed === 1 && !continuous && !offset ? await files.begin(key) : null;
          let continuation;
          try {
            if (current?.id === id && current.owner === owner && !current.closing) {
              // Frames can still arrive from a cancelled camera stream. A
              // new transport isolates the clocks when changing scan modes
              // or restarting an interrupted fast scan.
              if (current.archiveSpeed !== undefined && (current.archiveSpeed !== speed ||
                  (speed > 1 && current.archiveInterrupted))) throw new DeviceError('sessionExpired', 410);
              current.archiveSpeed = speed;
              const run = continuous ? archiveRun(index, clip) : null;
              try {
                continuation = await current.command('play', { start, duration: clip.duration, offset, speed, following: run?.following }, abort.signal, (kind, part) => {
                  if (kind === 'F') { output.format(part.toString('ascii'), run?.end); return; }
                  if (kind !== 'M') return;
                  if (res.writableLength > mediaQueueLimit || res.destroyed) throw new DeviceError('cameraUnavailable');
                  output.media(part);
                  capture?.append(part);
                });
              } finally {
                current.archiveInterrupted = abort.signal.aborted;
              }
            } else {
              if (owner) throw new DeviceError('sessionExpired', 410);
              await exclusive(target, abort.signal, async () => {
                await waitCamera(target.did, abort.signal);
                await streamClip(target, start, clip.duration, output, abort.signal, capture);
              });
            }
            abort.signal.throwIfAborted();
            const downloadable = await capture?.commit({ offset: output.offset, type: output.type });
            output.end(undefined, continuation, downloadable);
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
    const [available, sources] = await Promise.all([
      stat(executable).then(info => info.isFile(), () => false), configuredCameras(),
    ]);
    return {
      available, sessions: sessions.size, cameraLeases: busy.size,
      configuredChannels: sources.size, liveClients: [...live.values()].reduce((sum, count) => sum + count, 0),
      recentErrors: [...recentErrors],
    };
  }

  return { handle, holdLive, identities, health };
}
