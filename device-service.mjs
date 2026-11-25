import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectDeviceSession } from './device-session.mjs';

const executable = fileURLToPath(new URL('./local/camera-device.exe', import.meta.url));
const config = process.env.CAMERA_GO2RTC_CONFIG || 'C:/go2rtc_win64/go2rtc.yaml';
const timeZone = 'Asia/Jerusalem';
const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const recordingModels = new Set([
  'isa.camera.hlc7', 'chuangmi.camera.061a03', 'chuangmi.camera.046c04',
  'mxiang.camera.c301', 'mxiang.camera.moc006', 'mxiang.camera.c500os',
]);
const motorModels = new Set(['chuangmi.camera.061a03', 'chuangmi.camera.046c04', 'mxiang.camera.c500os', 'mxiang.camera.moc006', 'mxiang.camera.c301']);
const directions = new Set(['up', 'down', 'left', 'right']);
const workerErrors = new Set(['invalidRequest', 'invalidCamera', 'profileUnavailable', 'profileSignIn',
  'cameraUnavailable', 'unsupported', 'cameraBusy', 'archiveUnavailable', 'clipMissing', 'clipIncomplete']);
const maxFile = 16 * 1024 * 1024;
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
  const { did, model, lens } = source;
  return {
    ...source,
    group: createHmac('sha256', groupKey).update(did).digest('hex').slice(0, 24),
    recordings: recordingModels.has(model),
    move: lens === '0' && motorModels.has(model),
    direct: recordingModels.has(model),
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
  const timeout = operation === 'play' ? Math.max(extra.duration + 24, 85) * 1000 : operation === 'step' ? 11000 : 55000;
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
        if (workerErrors.has(kind)) return resolve(new DeviceError(kind, kind === 'cameraBusy' ? 409 : 502));
      } catch {
        // Only known error codes leave the worker.
      }
      return resolve(new DeviceError('cameraUnavailable'));
    });
  });
  const { did, model, host, lens } = target;
  const command = JSON.stringify({ operation, did, model, host, lens, ...extra }) + '\n';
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

async function streamClip(target, start, duration, output, signal) {
  const { worker, done } = startTool(target, 'play', { start, duration }, signal);
  let prefix = Buffer.alloc(0);
  let retained = [];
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
      if (length <= maxFile) retained.push(bytes);
      else retained = [];
      if (!output.media(bytes)) await once(output.response, 'drain', { signal });
    }
    const error = await done;
    if (error) throw error;
    if (prefix !== undefined || !length) throw new DeviceError('clipIncomplete');
    return retained.length ? Buffer.concat(retained) : null;
  } finally {
    if (worker.exitCode === null) worker.kill();
    await done;
  }
}

function archiveOutput(res, headers, framed) {
  let offset = '0';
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
    format(line) {
      const [type, firstFrame = '0'] = line.split('\t');
      if (!videoType.test(type) || res.headersSent) throw new DeviceError('clipIncomplete');
      offset = /^\d{1,6}$/.test(firstFrame) ? firstFrame : '0';
      const timing = { ...headers, 'X-Camera-Start-Offset': offset };
      res.writeHead(200, framed ? { ...timing, 'Content-Type': 'application/octet-stream', 'X-Camera-Video-Type': type }
        : { ...timing, 'Content-Type': type });
      res.flushHeaders();
    },
    media(bytes) {
      if (!bytes.length) return true;
      return framed ? packet('M', bytes) : res.write(bytes);
    },
    end(error) {
      if (res.destroyed || res.writableEnded) return;
      if (framed) {
        if (error) packet('E', Buffer.from(error));
        else packet('X');
      }
      res.end();
    },
  };
}

function writeMedia(res, req, bytes, start, headers, download) {
  let from = 0;
  let to = bytes.length - 1;
  const range = req.headers.range;
  if (range) {
    const match = range.match(/^bytes=(\d*)-(\d*)$/);
    if (match?.[1]) {
      from = Number(match[1]);
      to = match[2] ? Math.min(to, Number(match[2])) : to;
    } else if (match?.[2] && Number(match[2]) > 0) {
      from = Math.max(bytes.length - Number(match[2]), 0);
    } else from = bytes.length;
    if (from >= bytes.length || to < from) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + bytes.length }).end();
      return;
    }
  }
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': to - from + 1,
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="camera-' + start + '.mp4"',
    ...(range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + bytes.length }),
  });
  res.end(req.method === 'HEAD' ? undefined : bytes.subarray(from, to + 1));
}

export function createDeviceService({ streams, cameraId, send, headers, origin }) {
  const busy = new Set();
  const sessions = new Map();
  const live = new Map();
  const motorTimes = new Map();
  const indexes = new Map();
  const archiveQueue = new Map();
  let fileCache;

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
      if (response.writableLength > maxFile || response.destroyed) throw new DeviceError('cameraUnavailable');
      response.write(bytes);
    }
  }

  async function startSession(target, id, owner, res, signal, review) {
    const previous = sessions.get(target.group);
    if (previous?.signal.aborted) await previous.closed;
    await exclusive(target, async () => {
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
            catch { transport.stop(); }
          }
          return;
        }
        requests.get(commandId)?.(kind, bytes);
      }, () => {
        shutdown();
        for (const request of requests.values()) request('E', Buffer.from('cameraUnavailable'));
      });
      const readyDeadline = setTimeout(() => {
        if (!res.headersSent) transport.stop();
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
        id, owner, signal, closed: done,
        command(operation, fields, signal, onData) {
          return new Promise((resolve, reject) => {
            if (stopping || signal.aborted) return reject(new DeviceError('cameraUnavailable'));
            clearTimeout(reviewIdle);
            const commandId = transport.command(operation, fields);
            let cancelling;
            const complete = (err, value) => {
              clearTimeout(timeout);
              requests.delete(commandId);
              signal.removeEventListener('abort', cancel);
              if (!stopping) resetReviewIdle();
              if (err) reject(err);
              else resolve(value);
            };
            const cancel = () => {
              if (operation !== 'play') return complete(new DeviceError('timedOut', 504));
              if (cancelling) return;
              cancelling = new DeviceError('timedOut', 504);
              transport.command('cancel', {}, commandId);
              clearTimeout(timeout);
              timeout = setTimeout(() => {
                shutdown();
                complete(cancelling);
              }, 6500).unref();
            };
            let timeout = setTimeout(cancel, operation === 'play' ? (fields.duration + 25) * 1000
              : operation === 'catalog' ? 48000 : 4500).unref();
            signal.addEventListener('abort', cancel, { once: true });
            requests.set(commandId, (kind, bytes) => {
              try {
                if (cancelling) {
                  if (kind === 'E' || kind === 'X') complete(cancelling);
                  return;
                }
                if (kind === 'J') complete(null, JSON.parse(bytes));
                else if (kind === 'X') complete();
                else if (kind === 'E') {
                  const error = bytes.toString('ascii');
                  complete(new DeviceError(workerErrors.has(error) ? error : 'cameraUnavailable', error === 'cameraBusy' ? 409 : 502));
                } else onData?.(kind, bytes);
              } catch (error) {
                if (operation === 'play') transport.command('cancel', {}, commandId);
                complete(error);
              }
            });
          });
        },
      });
      try {
        const error = await done;
        if (error) throw error;
        if (!signal.aborted) throw new DeviceError('cameraUnavailable');
      } finally {
        sessions.delete(target.group);
      }
    });
  }

  async function exclusive(target, task) {
    if (busy.has(target.group)) throw new DeviceError('cameraBusy', 409);
    busy.add(target.group);
    try { return await task(); }
    finally { busy.delete(target.group); }
  }

  async function holdLive(name) {
    const source = (await configuredCameras()).get(name);
    if (!source) return () => {};
    const { did } = source;
    if (busy.has(targetFor(source).group)) return null;
    live.set(did, (live.get(did) ?? 0) + 1);
    return () => {
      const left = (live.get(did) ?? 1) - 1;
      if (left) live.set(did, left);
      else live.delete(did);
    };
  }

  async function waitCamera(did, signal) {
    for (let i = 0; i < 6; i++) {
      if (signal.aborted) throw new DeviceError('timedOut', 504);
      const configured = await configuredCameras();
      const active = live.has(did) || Object.entries(await streams()).some(([name, stream]) =>
        stream.consumers?.length && configured.get(name)?.did === did);
      if (!active) return;
      await delay(250, undefined, { signal });
    }
    throw new DeviceError('cameraInUse', 409);
  }

  async function handle(req, res, url) {
    const handler = url.pathname.match(/^\/api\/(?:device-capabilities|devices\/([a-f0-9]{24})\/(step|archive|session)(?:\/(\d{1,10}))?)$/);
    if (!handler) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    let output;
    try {
      const [, id, action, startText] = handler;
      if (action === 'step') {
        if (req.method !== 'POST' || req.headers.origin !== origin ||
            req.headers['x-camera-action'] !== 'step') throw new DeviceError('invalidRequest', 403);
      } else if (!(req.method === 'GET' || req.method === 'HEAD')) {
        throw new DeviceError('invalidRequest', 405);
      }
      const [configured, inventory] = await Promise.all([configuredCameras(), streams()]);
      if (!id) {
        const devices = Object.keys(inventory).flatMap(name => {
          const target = targetFor(configured.get(name));
          if (!target) return [];
          const { group, recordings, move, direct } = target;
          return [{ id: cameraId(name), group, recordings, move, direct }];
        });
        json({ devices });
        return true;
      }
      const name = Object.keys(inventory).find(name => cameraId(name) === id);
      const target = targetFor(configured.get(name));
      if (!target || !(action === 'step' ? target.move : action === 'session' ? target.direct : target.recordings)) {
        throw new DeviceError('unsupported', 404);
      }
      const owner = url.searchParams.get('view');
      if (owner !== null && !/^[a-f0-9-]{36}$/.test(owner)) throw new DeviceError('invalidRequest', 400);
      if (action === 'session') {
        if (req.method !== 'GET' || startText !== undefined || !owner) throw new DeviceError('invalidRequest', 405);
        await startSession(target, id, owner, res, abort.signal, url.searchParams.get('mode') === 'archive');
        return true;
      }
      let active = sessions.get(target.group);
      for (let attempt = 0; owner && !active && attempt < 10; attempt++) {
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
        else await exclusive(target, async () => {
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
        const key = indexKey + ':' + start;
        if (url.searchParams.get('download') === '1') {
          if (fileCache?.key !== key || fileCache.expires < Date.now()) throw new DeviceError('clipMissing', 404);
          writeMedia(res, req, fileCache.bytes, start, headers, true);
          return true;
        }
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        if (fileCache?.key === key && fileCache.expires > Date.now()) {
          writeMedia(res, req, fileCache.bytes, start, { ...headers, 'X-Camera-Start-Offset': fileCache.offset }, false);
          return true;
        }
        output = archiveOutput(res, headers, url.searchParams.get('stream') === '1');
        await archiveTurn(target.group, abort.signal, async () => {
          let current = sessions.get(target.group);
          if (current?.id === id && current.owner === owner) {
            if (current.signal.aborted) { await current.closed; current = undefined; }
          } else if (current?.signal.aborted) { await current.closed; current = undefined; }
          abort.signal.throwIfAborted();
          let bytes;
          if (current?.id === id && current.owner === owner) {
            let length = 0;
            let chunks = [];
            await current.command('play', { start, duration: clip.duration }, abort.signal, (kind, part) => {
              if (kind === 'F') { output.format(part.toString('ascii')); return; }
              if (kind !== 'M') return;
              if (res.writableLength > maxFile || res.destroyed) throw new DeviceError('cameraUnavailable');
              output.media(part);
              length += part.length;
              if (length <= maxFile) chunks.push(part);
              else chunks = [];
            });
            bytes = chunks.length ? Buffer.concat(chunks) : null;
          } else {
            bytes = await exclusive(target, async () => {
              await waitCamera(target.did, abort.signal);
              return streamClip(target, start, clip.duration, output, abort.signal);
            });
          }
          if (bytes) {
            const entry = { key, bytes, offset: output.offset, expires: Date.now() + 180000 };
            fileCache = entry;
            setTimeout(() => { if (fileCache === entry) fileCache = undefined; }, 180000).unref();
          }
          output.end();
        });
        return true;
      }

      if (!index || url.searchParams.get('refresh') === '1') {
        if (owner && !session) throw new DeviceError('cameraBusy', 409);
        const entries = await archiveTurn(target.group, abort.signal, async () => session && !session.signal.aborted
          ? await session.command('catalog', {}, abort.signal) ?? [] : JSON.parse(await exclusive(target, async () => {
            await waitCamera(target.did, abort.signal);
            return runTool(target, 'catalog', {}, abort.signal);
          })) ?? []);
        const byDay = new Map();
        const starts = new Map();
        for (const clip of entries) {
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
        index = { byDay, starts, days, eventDays, expires: Date.now() + catalogLifetime };
        indexes.set(indexKey, index);
        setTimeout(() => { if (indexes.get(indexKey) === index) indexes.delete(indexKey); }, catalogLifetime).unref();
      }
      const { days, eventDays } = index;
      const instant = url.searchParams.get('at');
      if (instant !== null && (!/^\d{1,10}$/.test(instant) || +instant <= 0 || +instant > 0xffffffff)) {
        throw new DeviceError('invalidRequest', 400);
      }
      const at = instant === null ? undefined : Number(instant);
      const date = at === undefined ? (url.searchParams.get('date') ?? days[0] ?? null)
        : calendar.format(new Date(at * 1000));
      const clips = index.byDay.get(date) ?? [];
      if (at === undefined) json({ timeZone, days, eventDays, date, clips });
      else {
        const preceding = new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
        function covering(values) {
          return values?.findLast(clip => clip.start <= at && at < clip.start + clip.duration);
        }
        const match = covering(clips) ?? covering(index.byDay.get(preceding));
        json({ timeZone, days, eventDays, date, clips, match: match ?? null });
      }
    } catch (error) {
      const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        if (output) output.end(code);
        else res.end();
      } else if (!res.destroyed && !res.writableEnded) json({ error: code }, error instanceof DeviceError ? error.status : 502);
    }
    return true;
  }
  return { handle, holdLive };
}
