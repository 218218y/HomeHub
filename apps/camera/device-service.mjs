import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bindDeviceSession } from './device-session.mjs';
import { supportsTalk, talkCommand, talkRequestLimit, otherTalkActive } from './camera-talk.mjs';
import { createSharedLive } from './shared-live.mjs';
import { archiveFiles, archiveReport, coversClip, probeArchiveFile } from './archive-files.mjs';
import { addressKey, applyCameraAddress, cameraAddresses, privateAddress } from './camera-addresses.mjs';
import { addressRecovery, classifyAddressRecovery, reconcileAddress } from './address-recovery.mjs';
import { dataDirectory } from './runtime-paths.mjs';
import { archiveOutput, archiveRun, planArchiveWindow, writeMedia } from './archive-output.mjs';
import { archiveRecordingSource } from './archive-recording.mts';
import { archiveQueue } from './archive-queue.mjs';
import { cachedCatalog, catalogDay, recordingCatalog, needsPlaybackCatalog } from './recording-catalog.mts';
import { recordingCatalogRefresh } from './recording-catalog-refresh.mts';
import { recordingCatalogDisk } from './recording-catalog-disk.mts';
import { idleCatalog } from './idle-catalog.mts';
import { addressLookupGate, backgroundConnectionRecovery } from './connection-recovery.mjs';
import { liveRecordings, liveRecordingSource } from './live-recording.mts';
import { archiveReadPolicy, playbackOptions, requireArchiveSession } from './archive-request.mts';
import { cameraInventory } from './device-inventory.mjs';
import { activeWorkers, runTool, startTool, stopWorkers, verifyBuild } from './device-tool.mjs';
import { cameraPowerKey, cameraPowerState } from './camera-power-state.mjs';
import { DeviceError, mediaQueueLimit, nativeReleaseMs, videoType } from './device-protocol.mts';

const directions = new Set(['up', 'down', 'left', 'right']);
const viewId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const groupKey = randomBytes(32);
// These families stopped delivering media while off and recovered after ON.
const qualifiedPowerModels = new Set(['isa.camera.hlc7', 'chuangmi.camera.046c04', 'chuangmi.camera.061a03',
  'mxiang.camera.c301', 'mxiang.camera.moc006', 'mxiang.camera.c500os']);
const canSwitchPower = target => target?.power && !target.missing && qualifiedPowerModels.has(target.model);
const liveQualityModels = new Set([...qualifiedPowerModels, 'isa.camera.hlc9a']);
const hasLiveQuality = target => liveQualityModels.has(target.model) && !target.missing;

function channelAllowlist(value) {
  return value === undefined ? undefined : new Set(value.split(',').map(id => id.trim()).filter(id => /^[a-f0-9]{24}$/.test(id)));
}

function nativeWindowAuthorized(header) {
  const token = process.env.CAMERA_ARCHIVE_LONG_NATIVE_TOKEN;
  return typeof header === 'string' && /^[a-f0-9]{64}$/.test(header) &&
    /^[a-f0-9]{64}$/.test(token ?? '') && timingSafeEqual(Buffer.from(header), Buffer.from(token));
}

function targetFor(source) {
  if (!source) return null;
  const { did } = source;
  return {
    ...source,
    group: createHmac('sha256', groupKey).update(did).digest('hex').slice(0, 24),
    direct: supportsDirect(source),
  };
}

function recordingIndexKey(target, revision) {
  return createHash('sha256').update(JSON.stringify([
    revision, target.did, target.model, target.lens, target.xiaomiAccount, target.xiaomiRecord,
  ])).digest('hex');
}

export async function waitForNativeRelease(active, sameLiveTab, signal) {
  signal.throwIfAborted();
  if (!active) return true;
  if (!sameLiveTab) return false;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(nativeReleaseMs)]);
  const { promise, resolve } = Promise.withResolvers();
  const expire = () => resolve(false);
  budget.addEventListener('abort', expire, { once: true });
  try {
    return await Promise.race([active.released.then(() => !budget.aborted), promise]);
  } finally { budget.removeEventListener('abort', expire); }
}

// Older verified device binaries used a single live/SD model allowlist.
const supportsDirect = source => (source.direct ?? source.recordings) === true;

async function input(req, limit = 1024) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new DeviceError('invalidRequest', 415);
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw new DeviceError('invalidRequest', 400);
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new DeviceError('invalidRequest', 400);
  }
}

export function createDeviceService({ readEngineStreams, updateSource, cameraId, send, headers, origin }) {
  const busy = new Map();
  const sessions = new Map();
  const live = new Map();
  const controls = new Map();
  const shared = new Map();
  const powerStates = new Map();
  const powerReads = new Map();
  const powerWrites = new Set();
  const powerJournal = cameraPowerState(dataDirectory);
  const powerRetry = new Map();
  const eventCache = new Map();
  // References are process-local, scoped to the current inventory and camera.
  // Neither cloud storage identifiers nor credentials reach the browser.
  const eventImageRefs = new Map();
  const eventImages = new Map();
  const eventImageRefresh = recordingCatalogRefresh({ retryAfter: 10000, maxRetry: 60000, capacity: 512 });
  let eventImageBytes = 0, imageReaders = 0, imageWaiters = 0;
  const imageRefTTL = 15 * 60 * 1000;
  const imageCacheLimit = 16 * 1024 * 1024;
  const eventRefresh = recordingCatalogRefresh({ maxRetry: 90000, capacity: 100 });
  let eventReaders = 0;
  function liveFor(did, configured) {
    for (const interests of live.values()) {
      if (interests.did === did || (!interests.did && configured.get(interests.name)?.did === did)) return true;
    }
    return false;
  }
  const motorTimes = new Map();
  const recentErrors = [];
  const backgroundRecovery = backgroundConnectionRecovery();
  const traceHandoffs = process.env.CAMERA_HANDOFF_DIAGNOSTICS === '1';
  const handoffs = [];
  const addressAttempts = addressLookupGate();
  const addressProjection = new Map();
  const recovery = addressRecovery(dataDirectory);
  const recoveryAttempts = new Map();
  const addresses = cameraAddresses(dataDirectory);
  const indexes = recordingCatalog();
  const catalogRefresh = recordingCatalogRefresh();
  const catalogDisk = recordingCatalogDisk(new URL('recording-catalog-cache.json', dataDirectory));
  const idleReads = idleCatalog();
  const serviceCatalogSubscriber = new AbortController().signal;
  const idleCatalogIds = channelAllowlist(process.env.CAMERA_CATALOG_IDLE_IDS);
  const liveCatalogIds = channelAllowlist(process.env.CAMERA_CATALOG_LIVE_IDS);
  let liveCatalogue;
  const recordingIds = channelAllowlist(process.env.CAMERA_LIVE_RECORDING_IDS);
  const engineRecordingIds = channelAllowlist(process.env.CAMERA_GO2RTC_RECORDING_IDS ?? '');
  const archiveRecordingIds = channelAllowlist(process.env.CAMERA_ARCHIVE_RECORDING_IDS);
  const recordable = new Map();
  const archiveCaptures = new Map();
  const recordingPath = process.env.CAMERA_LIVE_RECORDING_DIRECTORY;
  const recordingBudget = Number(process.env.CAMERA_LIVE_RECORDING_MAX_MIB ?? 10240);
  const recordings = (!recordingPath || isAbsolute(recordingPath)) && Number.isSafeInteger(recordingBudget) &&
    recordingBudget >= 16 && recordingBudget <= 102400 ? liveRecordings(recordingPath || fileURLToPath(new URL('live-recordings/', dataDirectory)),
      { maxBytes: recordingBudget * 1024 * 1024 }) : undefined;
  const archives = archiveQueue();
  const files = archiveFiles(fileURLToPath(new URL('archive-cache/', dataDirectory)));

  async function cameraEvents(target, revision, params, signal) {
    if (!target?.recordings || target.missing || !revision) throw new DeviceError('unsupported', 404);
    if ([...params].length !== 2 || !/^\d{13}$/.test(params.get('begin') ?? '') || !/^\d{13}$/.test(params.get('end') ?? '')) {
      throw new DeviceError('invalidRequest', 400);
    }
    const beginMs = Number(params.get('begin'));
    const endMs = Number(params.get('end'));
    if (endMs <= beginMs || endMs - beginMs > 90000000 || endMs > Date.now() + 1000) throw new DeviceError('invalidRequest', 400);
    const scope = recordingIndexKey(target, revision);
    const key = JSON.stringify([scope, beginMs, endMs]);
    const existing = eventCache.get(key);
    if (existing && Date.now() < existing.expires) return existing.data;
    return eventRefresh.refresh(key, signal, {
      cancelWhenUnobserved: true,
      fallback(error) { throw error ?? new DeviceError('cameraEventsUnavailable', 502); },
      async read(workerSignal) {
        if (eventReaders >= 2) throw new DeviceError('cameraBusy', 429);
        eventReaders++;
        try {
          const data = JSON.parse(await runTool(target, 'cameraEvents', { eventWindow: { beginMs, endMs } }, workerSignal));
          if (!Array.isArray(data.events) || data.events.length > 300 || typeof data.partial !== 'boolean' ||
              data.events.some(event => !Number.isSafeInteger(event?.atMs) || event.atMs < beginMs || event.atMs >= endMs ||
                !['person', 'motion', 'unknown'].includes(event.kind))) throw new DeviceError('cameraEventsUnavailable', 502);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision) throw new DeviceError('sessionExpired', 410);
          workerSignal.throwIfAborted();
          const checkedAt = Date.now();
          const value = { partial: data.partial, scope: target.model === 'mxiang.camera.c500os' ? 'device' : 'lens',
            checkedAt, events: data.events.map(({ atMs, kind, image }) => {
              const imageRef = registerEventImage(scope, image, checkedAt);
              return imageRef ? { atMs, kind, imageRef } : { atMs, kind };
            }) };
          eventCache.set(key, { data: value, expires: checkedAt + (data.partial ? 15000 : 120000) });
          if (eventCache.size > 100) eventCache.delete(eventCache.keys().next().value);
          return { value, partial: data.partial };
        } finally { eventReaders--; }
      },
    });
  }

  function registerEventImage(scope, image, now) {
    if (typeof image?.fileId !== 'string' || !image.fileId || image.fileId.length > 128 ||
        typeof image.storeId !== 'string' || !image.storeId || image.storeId.length > 2048) return undefined;
    const ref = createHmac('sha256', groupKey).update(JSON.stringify([scope, image.fileId, image.storeId])).digest('hex');
    eventImageRefs.delete(ref);
    eventImageRefs.set(ref, { scope, image: { fileId: image.fileId, storeId: image.storeId }, expires: now + imageRefTTL });
    while (eventImageRefs.size > 30000) eventImageRefs.delete(eventImageRefs.keys().next().value);
    return ref;
  }

  async function cameraEventImage(target, revision, params, signal) {
    if (!target?.recordings || target.missing || !revision) throw new DeviceError('unsupported', 404);
    const ref = params.get('ref');
    if ([...params].length !== 1 || !/^[a-f0-9]{64}$/.test(ref ?? '')) throw new DeviceError('invalidRequest', 400);
    const entry = eventImageRefs.get(ref);
    if (!entry || entry.scope !== recordingIndexKey(target, revision) || entry.expires <= Date.now()) {
      throw new DeviceError('sessionExpired', 410);
    }
    const cached = eventImages.get(ref);
    if (cached) {
      eventImages.delete(ref);
      eventImages.set(ref, cached);
      return cached;
    }
    // A small independent queue prevents snapshots from flooding native workers.
    // Coalesce concurrent requests for the same image, including multiple viewers.
    return eventImageRefresh.refresh(ref, signal, {
      cancelWhenUnobserved: true,
      fallback(error) { throw error ?? new DeviceError('cameraEventsUnavailable', 502); },
      async read(workerSignal) {
        if (imageWaiters >= 24) throw new DeviceError('cameraBusy', 429);
        const deadline = AbortSignal.any([workerSignal, AbortSignal.timeout(25000)]);
        imageWaiters++;
        try {
          while (imageReaders >= 2) await delay(75, undefined, { signal: deadline });
          deadline.throwIfAborted();
          imageReaders++;
        } finally { imageWaiters--; }
        try {
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision) throw new DeviceError('sessionExpired', 410);
          const image = await runTool(target, 'cameraEventImage', { eventImage: entry.image }, deadline);
          deadline.throwIfAborted();
          if (image.length < 4 || image.length > 2 * 1024 * 1024 || image[0] !== 255 || image[1] !== 216 ||
              image.at(-2) !== 255 || image.at(-1) !== 217) throw new DeviceError('cameraEventsUnavailable', 502);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision) throw new DeviceError('sessionExpired', 410);
          eventImages.set(ref, image);
          eventImageBytes += image.length;
          while (eventImageBytes > imageCacheLimit || eventImages.size > 256) {
            const oldest = eventImages.keys().next().value;
            eventImageBytes -= eventImages.get(oldest).length;
            eventImages.delete(oldest);
          }
          return { value: image, partial: false };
        } finally { imageReaders--; }
      },
    });
  }

  function assertPowered(target) {
    if (powerWrites.has(target.group)) throw new DeviceError('cameraBusy', 409);
    if (!canSwitchPower(target)) return;
    const saved = powerJournal.get(cameraPowerKey(target));
    if (saved === 'off') throw new DeviceError('cameraOff', 409);
    if (saved) throw new DeviceError('powerUnverified', 409);
  }

  async function getPower(target, signal, options = {}) {
    const result = JSON.parse(await runTool(target, 'cameraPower', { powerLab: options }, signal));
    if (typeof result.on !== 'boolean') throw new DeviceError('powerUnverified', 502);
    const verifiedAt = new Date().toISOString();
    const state = { on: result.on, verifiedAt };
    return state;
  }

  async function rememberPower(key, state) {
    await powerJournal.set(key, state.on ? undefined : 'off').catch(() => {
      throw new DeviceError('powerUnverified', 503);
    });
    powerStates.set(key, state);
    return state;
  }

  async function readPower(target, signal) {
    await powerJournal.load();
    const key = cameraPowerKey(target);
    if (powerWrites.has(target.group) || powerReads.has(target.group)) throw new DeviceError('cameraBusy', 409);
    const saved = powerStates.get(key);
    if (saved && Date.now() - Date.parse(saved.verifiedAt) < 5000) return saved;
    if (powerReads.size >= 2) throw new DeviceError('cameraBusy', 429);
    const operation = getPower(target, signal).then(state => rememberPower(key, state));
    powerReads.set(target.group, operation);
    try { return await operation; }
    finally { powerReads.delete(target.group); }
  }

  async function changePower(target, configured, request, signal) {
    await powerJournal.load();
    const key = cameraPowerKey(target);
    if (powerWrites.has(target.group)) throw new DeviceError('cameraBusy', 409);
    powerWrites.add(target.group);
    try {
      await powerReads.get(target.group)?.catch(() => {});
      await idleReads.preempt(target.group);
      signal.throwIfAborted();
      if (!request.on) {
        const current = busy.get(target.group);
        if (current?.signal.aborted || sessions.get(target.group)?.closing || shared.get(target.group)?.stopping) {
          await waitForNativeRelease(current, true, signal);
        }
        const occupied = () => busy.has(target.group) || controls.has(target.group) || archives.has(target.group) ||
          addressProjection.has(target.group) || liveFor(target.did, configured);
        if (occupied()) throw new DeviceError('cameraInUse', 409);
        const streams = await readEngineStreams({ signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
        signal.throwIfAborted();
        if (!streams) throw new DeviceError('engineUnavailable', 503);
        if (occupied() || engineUsesCamera(target.did, configured, streams)) throw new DeviceError('cameraInUse', 409);
      }
      signal.throwIfAborted();
      await powerJournal.set(key, 'verify').catch(() => { throw new DeviceError('powerUnverified', 503); });
      powerStates.delete(key);
      try {
        // Once the journal has committed, complete observation even if the requesting tab closes.
        const result = await getPower(target, AbortSignal.timeout(22000), request);
        if (result.on !== request.on) throw new DeviceError('powerUnverified', 502);
        return await rememberPower(key, result);
      } catch (error) {
        const observed = await getPower(target, AbortSignal.timeout(10000)).catch(() => null);
        if (observed) await rememberPower(key, observed);
        if (observed?.on === request.on) return observed;
        throw error;
      }
    } finally { powerWrites.delete(target.group); }
  }

  function liveRecordingAllowed(target, id) {
    return Boolean(recordings && target.direct && !target.missing && (recordingIds?.has(id) ?? true));
  }

  function archiveRecordingAllowed(target, id) {
    return Boolean(recordings && target.direct && target.recordings && !target.missing && (archiveRecordingIds?.has(id) ?? true));
  }

  function engineRecordingAllowed(id) {
    return Boolean(recordings && engineRecordingIds.has(id));
  }

  function beginHandoff(target, direction) {
    if (!traceHandoffs || target.model !== 'mxiang.camera.c500os') return undefined;
    const now = performance.now();
    const flow = { correlation: randomBytes(8).toString('hex'), direction, events: [] };
    handoffs.push(flow);
    if (handoffs.length > 20) handoffs.shift();
    return (stage, counts) => {
      if (flow.events.length < 16) flow.events.push({ stage, elapsedMs: Math.round(performance.now() - now), ...counts });
    };
  }

  async function streams() {
    const state = await readEngineStreams();
    if (!state) throw new DeviceError('engineUnavailable', 503);
    return state;
  }

  const currentSession = (target, expected, id, owner) =>
    requireArchiveSession(sessions.get(target.group), expected, id, owner);

  async function readClip(target, configured, id, owner, expected, clip, options, signal, receive, onReport) {
    const fields = { start: clip.start, duration: clip.duration, ...options };
    const consume = (kind, part, pipeSignal, openMs) => {
      if (kind === 'A') onReport(archiveReport(part, options.coverage || options.scanFour || options.diagnostics));
      else return receive(kind, part, pipeSignal, openMs);
    };
    if (owner) {
      const current = currentSession(target, expected, id, owner);
      if (current.recordingSource) recordings.end(current.recordingSource.generation);
      // Delayed frames from another scan mode would share the same clock.
      if (current.archiveSpeed !== undefined && (current.archiveSpeed !== options.speed ||
          (options.speed > 1 && current.archiveInterrupted))) throw new DeviceError('sessionExpired', 410);
      current.archiveSpeed = options.speed;
      try { return await current.command('play', fields, signal, consume); }
      finally { current.archiveInterrupted = signal.aborted; }
    }
    return exclusive(target, signal, async () => {
      await waitCamera(target.did, configured, signal);
      signal.throwIfAborted();
      const started = performance.now();
      const session = bindDeviceSession(await startTool(target, 'session', { review: true, single: true }, signal),
        { review: true, keepIdle: false, signal });
      try {
        await session.ready;
        const openMs = performance.now() - started;
        return await session.command('play', fields, signal, (kind, part, pipeSignal) => consume(kind, part, pipeSignal, openMs));
      } finally { await session.stop(); }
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

  async function startSession(target, configured, id, owner, signal, review, onLive, onReady, { ticket, tab, revision, recordingSource, liveQuality } = {}) {
    await exclusive(target, signal, async trace => {
      await waitCamera(target.did, configured, signal, trace);
      signal.throwIfAborted();
      const talk = !review && supportsTalk(target);
      const catalogueSource = !review && tab && liveCatalogAllowed(target, id) ? { firstMediaAt: undefined } : undefined;
      let seenMedia = false;
      const observe = onLive && (trace || catalogueSource) ? (kind, bytes) => {
        if (kind === 'F') trace?.('nativeFormat');
        if (!seenMedia && kind === 'M' && bytes.toString('ascii', 4, 8) === 'moof') {
          seenMedia = true;
          trace?.('nativeFragment');
          if (catalogueSource) catalogueSource.firstMediaAt = performance.now();
        }
        return onLive(kind, bytes);
      } : onLive;
      const session = bindDeviceSession(await startTool(target, 'session', { review, liveQuality, ...(talk && { talk }) }, signal),
        { signal, review, onLive: observe });
      trace?.('nativeWorkerStarted');
      Object.assign(session, { id, owner, talk, tab, revision, recordingSource, catalogueSource });
      sessions.set(target.group, session);
      try {
        await session.ready;
        backgroundRecovery.authenticated(target);
        if (review && !signal.aborted) onReady();
        const error = await session.closed;
        if (error) throw error;
        if (!signal.aborted) throw new DeviceError('cameraUnavailable');
      } finally {
        await session.stop();
        sessions.delete(target.group);
        trace?.('nativeWorkerReleased');
      }
    }, { owner, review, ticket, id, tab });
  }

  async function exclusive(target, signal, task, session, warming = false) {
    await powerJournal.load();
    assertPowered(target);
    if (!warming) void idleReads.preempt(target.group);
    const started = Date.now();
    const deadline = started + nativeReleaseMs;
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
    assertPowered(target);
    const reservation = controls.get(target.group);
    if (reservation || session?.ticket) {
      if (!reservation || reservation.ticket !== session?.ticket || reservation.owner !== session.owner ||
          reservation.id !== session.id || (session.tab && reservation.tab !== session.tab) ||
          session.review) throw new DeviceError('cameraInUse', 409);
      clearTimeout(reservation.timer);
      controls.delete(target.group);
      reservation.trace?.('ticketConsumed');
    }
    const { resolve, promise: released } = Promise.withResolvers();
    busy.set(target.group, { session, signal, released });
    try { return await task(reservation?.trace); }
    catch (error) {
      const code = error instanceof DeviceError && /^[A-Za-z]{1,32}$/.test(error.message) ? error.message : 'cameraUnavailable';
      if (!signal.aborted) backgroundRecovery.failed(target, code);
      reservation?.trace?.(signal.aborted ? 'cancelled' : 'nativeOpenOrStreamFailed', { code });
      throw error;
    }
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
    if (busy.has(group) || controls.has(group) || addressProjection.has(group) ||
        liveFor(did, configured) || Date.now() < (recent?.retryAt ?? 0)) return false;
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

  async function holdLive(name, tab, close, signal) {
    await powerJournal.load();
    const { sources: configured, issue } = await cameraInventory();
    const source = configured.get(name);
    const target = targetFor(source);
    let trace;
    if (target) {
      assertPowered(target);
      void idleReads.preempt(target.group);
      if (controls.has(target.group)) return null;
      const native = busy.get(target.group);
      const group = shared.get(target.group);
      const sameLiveTab = Boolean(tab && !native?.session?.review &&
        (native?.session?.tab === tab || group?.ownedByTab(tab)));
      if (native) {
        trace = beginHandoff(target, 'xiaomiToGo2rtc');
        trace?.('nativeReleaseRequested');
        if (!await waitForNativeRelease(native, sameLiveTab || group?.stopping || native.signal.aborted, signal)) {
          trace?.(signal.aborted ? 'cancelled' : 'nativeReleaseUnconfirmed');
          return null;
        }
        trace?.('nativeReleased');
      }
    }
    signal.throwIfAborted();
    const host = source?.singleSource && await addresses.get(source);
    if (target && !addressProjection.has(target.group) && !await settleAddress(target, configured)) throw new DeviceError('addressRecoveryPending', 503);
    signal.throwIfAborted();
    if (target ? busy.has(target.group) || controls.has(target.group) : issue && (busy.size > 0 || controls.size > 0)) return null;
    if (target) assertPowered(target);
    const lease = Symbol();
    live.set(lease, { name, did: target?.did, tab, close });
    const release = () => live.delete(lease);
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
      trace?.('go2rtcProxyLeaseGranted');
      return release;
    } catch (error) {
      release();
      if (error instanceof DeviceError) throw error;
      throw new DeviceError('cameraUnavailable');
    }
  }

  function prepareControl(target, configured, id, { tab, owner }) {
    assertPowered(target);
    if (!viewId.test(tab ?? '') || !viewId.test(owner ?? '')) throw new DeviceError('invalidRequest', 400);
    if (busy.has(target.group)) throw new DeviceError('cameraInUse', 409);
    const previous = controls.get(target.group);
    if (previous) {
      if (previous.owner === owner && previous.tab === tab && previous.id === id) return previous.ticket;
      throw new DeviceError('cameraInUse', 409);
    }
    const viewers = [...live.values()].filter(item => (item.did ?? configured.get(item.name)?.did) === target.did);
    if (viewers.some(item => item.tab !== tab)) throw new DeviceError('cameraInUse', 409);
    const ticket = randomBytes(24).toString('hex');
    const trace = beginHandoff(target, 'go2rtcToXiaomi');
    trace?.('ticketIssued', { viewers: viewers.length });
    const entry = { ticket, owner, tab, id, trace, timer: setTimeout(() => {
      if (controls.get(target.group) !== entry) return;
      controls.delete(target.group);
      trace?.('ticketExpired');
    }, 8000).unref() };
    controls.set(target.group, entry);
    for (const item of viewers) item.close();
    return ticket;
  }

  function engineUsesCamera(did, configured, state) {
    return Object.entries(state ?? {}).some(([name, stream]) => configured.get(name)?.did === did &&
      (stream.consumers?.length || stream.producers?.some(producer => Object.keys(producer).some(key => key !== 'url'))));
  }

  async function waitCamera(did, configured, signal, trace) {
    const wait = AbortSignal.any([signal, AbortSignal.timeout(2300)]);
    const deadline = performance.now() + 2300;
    try {
      for (;;) {
        wait.throwIfAborted();
        const state = liveFor(did, configured) ? null : await readEngineStreams({ signal: wait });
        const active = liveFor(did, configured) || engineUsesCamera(did, configured, state);
        if (!active) {
          trace?.('engineOwnershipReleased', { producers: 0, consumers: 0 });
          return;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new DeviceError('cameraInUse', 409);
        await delay(Math.min(230, remaining), undefined, { signal: wait });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (wait.aborted) throw new DeviceError('cameraInUse', 409);
      throw error;
    }
  }

  function sharedPair(configured, target) {
    if (target.model !== 'mxiang.camera.c500os' || !target.sharedPeer) return false;
    const pair = [...configured].filter(([, item]) => item.did === target.did && item.model === target.model &&
      item.host === target.host && item.xiaomiAccount === target.xiaomiAccount);
    return pair.length === 2 && pair.every(([, item]) => item.sharedPeer) && pair.some(([, item]) => item.lens === '0') &&
      pair.some(([, item]) => item.lens === '1');
  }

  async function sharedStream(target, configured, owner, tab, signal, onLive, liveQuality) {
    await powerJournal.load();
    assertPowered(target);
    await idleReads.preempt(target.group);
    signal.throwIfAborted();
    let group = shared.get(target.group);
    if (group?.stopping) {
      await group.closed;
      signal.throwIfAborted();
      group = shared.get(target.group);
    }
    if (group && group.physicalHost !== (target.connect || target.host)) throw new DeviceError('cameraInUse', 409);
    if (!group) {
      assertPowered(target);
      if (busy.has(target.group) || controls.has(target.group)) throw new DeviceError('cameraInUse', 409);
      const { promise: released, resolve } = Promise.withResolvers();
      busy.set(target.group, { signal: new AbortController().signal, released });
      group = createSharedLive(async ownerSignal => {
        await waitCamera(target.did, configured, ownerSignal);
        return startTool(target, 'sharedLive', { liveQuality }, ownerSignal);
      }, error => {
        if (error instanceof DeviceError) backgroundRecovery.failed(target, error.message, 'sharedLive');
        shared.delete(target.group);
        busy.delete(target.group);
        resolve();
      });
      group.physicalHost = target.connect || target.host;
      shared.set(target.group, group);
    }
    return group.watch(target, owner, signal, (kind, bytes) => {
      if (kind === 'F') backgroundRecovery.authenticated(target);
      return onLive(kind, bytes);
    }, tab, liveQuality);
  }

  async function prepareTarget(target, configured) {
    if (!target.singleSource) return;
    const [records, { host: selected, issue: settingsIssue }] = await Promise.all([
      recovery.load().catch(() => null), addresses.committed(target),
    ]);
    if (settingsIssue) throw new DeviceError(settingsIssue, 409);
    const entry = records?.[addressKey(target)];
    if (!records || (entry && (
      ![entry.desired, entry.previous].includes(selected ?? target.host) ||
      entry.channels.some(name => !configured.has(name) || addressKey(configured.get(name)) !== addressKey(target))
    ))) throw new DeviceError('addressRecoveryPending', 503);
    // Native workers use the committed address. The go2rtc projection is
    // reconciled separately, and waitCamera still enforces exclusive ownership.
    target.connect = selected;
  }

  function rememberError(error, signal, target, operation, id, media) {
    if (signal.aborted || (error.status ?? 502) < 500 && !(operation === 'locate' && error.status === 409)) return;
    const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
    backgroundRecovery.failed(target, code, operation);
    recentErrors.push({ code, at: new Date().toISOString(), ...(operation && { operation }),
      ...(id && { camera: id }), ...(target?.model && { model: target.model, lens: target.lens }), ...(media && { media }) });
    if (recentErrors.length > 12) recentErrors.shift();
  }

  function catalogWarmupAllowed(target, id) {
    return (idleCatalogIds?.has(id) ?? true) && target.recordings && !target.missing;
  }

  function catalogueAttempt(key, index, status, nextAt) {
    const state = catalogRefresh.state(key);
    return {
      status, checkedAt: index ? new Date(index.verifiedAt).toISOString() : null,
      nextAllowedAt: new Date(nextAt).toISOString(), retryInMs: Math.max(0, nextAt - Date.now()),
      lastRefresh: state.lastRefresh,
    };
  }

  function proactiveCatalogue(key, index, interval) {
    const now = Date.now();
    const state = catalogRefresh.state(key);
    const retry = Date.parse(state.retryAt);
    if (retry > now) return catalogueAttempt(key, index, 'deferred', retry);
    const expires = (index?.verifiedAt ?? 0) + interval;
    if (index && !index.partial && (!index.stale || state.lastRefresh === 'complete') && state.lastRefresh !== 'failed' && expires > now) {
      return catalogueAttempt(key, index, 'fresh', expires);
    }
  }

  async function warmCatalog(target, id, configured, revision, signal) {
    if (!catalogWarmupAllowed(target, id) || !revision) throw new DeviceError('unsupported', 404);
    const key = recordingIndexKey(target, revision);
    const interval = 300000;
    const occupied = () => busy.has(target.group) || controls.has(target.group) || archives.has(target.group) ||
      addressProjection.has(target.group) || liveFor(target.did, configured);
    const current = indexes.get(key) ?? await catalogDisk.get(key);
    const skip = proactiveCatalogue(key, current, interval);
    if (skip?.status === 'fresh') return skip;
    const retryAt = backgroundRecovery.retryAt(target);
    if (retryAt) return { ...catalogueAttempt(key, current, 'deferred', Math.max(retryAt, Date.parse(skip?.nextAllowedAt) || 0)),
      reason: 'connectionCooldown' };
    if (skip) return skip;
    const defer = () => catalogueAttempt(key, indexes.get(key) ?? current, 'deferred', Date.now() + 15000);
    if (occupied() || liveCatalogue) return defer();
    let result;
    await idleReads.run(target.group, signal, async idleSignal => {
      const records = await recovery.load().catch(() => null);
      if (!records || records[addressKey(target)] || occupied()) return;
      await prepareTarget(target, configured);
      if (occupied() || (await cameraInventory({ cachedOnly: true })).revision !== revision) return;
      idleSignal.throwIfAborted();
      if (occupied()) return;
      await exclusive(target, idleSignal, async () => {
        const engine = await readEngineStreams({ signal: AbortSignal.any([idleSignal, AbortSignal.timeout(2300)]) });
        idleSignal.throwIfAborted();
        if (backgroundRecovery.retryAt(target) || !engine || engineUsesCamera(target.did, configured, engine) || liveFor(target.did, configured) ||
            catalogRefresh.state(key).refreshing) return;
        result = await catalogRefresh.refresh(key, serviceCatalogSubscriber, {
          // Hold the warming lease until the native process has actually exited.
          cancelWhenUnobserved: false,
          async read(jobSignal) {
            const readSignal = AbortSignal.any([idleSignal, jobSignal]);
            try {
              const result = JSON.parse(await runTool(target, 'catalog', {}, readSignal));
              readSignal.throwIfAborted();
              backgroundRecovery.authenticated(target);
              if ((await cameraInventory({ cachedOnly: true })).revision !== revision) throw new DeviceError('sessionExpired', 410);
              readSignal.throwIfAborted();
              const value = indexes.replace(key, result);
              void catalogDisk.remember(key, value);
              return { value, partial: result.partial };
            } catch (error) {
              if (readSignal.aborted) throw new DeviceError('cameraCancelled', 499);
              throw error;
            }
          },
          fallback(error) { throw error ?? new DeviceError('archiveUnavailable'); },
        });
      }, undefined, true);
    });
    signal.throwIfAborted();
    return result ? catalogueAttempt(key, result, 'refreshed', Date.now() + interval) : defer();
  }

  function liveCatalogAllowed(target, id) {
    return target.direct && target.recordings && !target.missing &&
      (liveCatalogIds?.has(id) ?? (target.model === 'isa.camera.hlc7' && target.lens === '0'));
  }

  async function refreshLiveCatalogue(target, id, revision, owner, tab, signal) {
    if (!liveCatalogAllowed(target, id) || !revision) throw new DeviceError('unsupported', 404);
    const session = sessions.get(target.group);
    if (!session || session.id !== id || session.owner !== owner || session.tab !== tab || session.revision !== revision) {
      throw new DeviceError('cameraInUse', 409);
    }
    if (!liveCatalogIds && session.liveTransport !== 'cs2+tcp') throw new DeviceError('unsupported', 409);
    function available() {
      return session && sessions.get(target.group) === session && !session.closing && session.id === id &&
        session.owner === owner && session.tab === tab && session.revision === revision &&
        performance.now() - session.catalogueSource?.firstMediaAt >= 1500 && !liveCatalogue && !idleReads.active &&
        (!session.talkTurn || session.talkTurn.state === 'stopped') &&
        (!session.recordingSource || !recordings.busy(session.recordingSource.generation));
    }
    const key = recordingIndexKey(target, revision);
    const interval = 120000;
    const current = indexes.get(key) ?? await catalogDisk.get(key);
    const skip = proactiveCatalogue(key, current, interval);
    if (skip) return skip;
    const defer = () => catalogueAttempt(key, indexes.get(key) ?? current, 'deferred', Date.now() + 15000);
    if (!available() || archives.has(target.group)) return defer();
    const value = await catalogRefresh.refresh(key, signal, {
      cancelWhenUnobserved: false,
      read: (workerSignal, onPromote) => archives.run(target.group, workerSignal, async () => {
        if (!available()) throw new DeviceError('cameraInUse', 409);
        liveCatalogue = session;
        try {
          const result = await session.command('catalog', {}, workerSignal);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision ||
              sessions.get(target.group) !== session || session.closing) throw new DeviceError('sessionExpired', 410);
          workerSignal.throwIfAborted();
          const value = indexes.replace(key, result);
          void catalogDisk.remember(key, value);
          return { value, partial: result.partial };
        } finally { liveCatalogue = undefined; }
      }, { catalogue: true, onPromote }),
      fallback(error) { throw error ?? new DeviceError('archiveUnavailable'); },
    });
    return catalogueAttempt(key, value, 'refreshed', Date.now() + interval);
  }

  async function capabilities(configured) {
    await powerJournal.load();
    const pending = await recovery.load().catch(() => null);
    const targets = [...configured].map(([name, source]) => [name, targetFor(source)]);
    const blocked = new Map();
    for (const [, target] of targets) {
      if (!canSwitchPower(target)) continue;
      const key = cameraPowerKey(target);
      if (powerJournal.get(key) && !powerWrites.has(target.group) && !powerReads.has(target.group)) blocked.set(key, target);
    }
    const availableReads = Math.max(0, 2 - powerReads.size);
    const due = [...blocked].filter(([key]) => (powerRetry.get(key) ?? 0) <= Date.now())
      .sort(([left], [right]) => (powerRetry.get(left) ?? 0) - (powerRetry.get(right) ?? 0)).slice(0, availableReads);
    for (const [key, target] of due) {
      powerRetry.set(key, Date.now() + 30000);
      if (powerRetry.size > 128) powerRetry.delete(powerRetry.keys().next().value);
      void readPower(target, AbortSignal.timeout(10000)).catch(() => {});
    }
    return new Map(targets.map(([name, target]) => {
      const { group, recordings, move, direct, singleSource } = target;
      const id = cameraId(name);
      const power = canSwitchPower(target);
      const key = power && cameraPowerKey(target);
      const saved = key && powerJournal.get(key);
      const observed = key && powerStates.get(key);
      const addressStatus = !pending ? 'unknown' : pending[addressKey(target)] ? 'recovering' : 'ready';
      return [name, { id, group, recordings, move, direct, locate: singleSource === true, addressStatus,
        ...(power && { power: true, powerPending: saved === 'verify',
          ...(saved === 'off' ? { poweredOff: true } : observed?.on ? { poweredOff: false } : {}) }),
        ...(recordings && !target.missing && { eventMetadata: true }),
        ...(hasLiveQuality(target) && { liveQuality: true }),
        ...(target.model === 'isa.camera.hlc7' && { originalHighProfile: true }),
        ...(catalogWarmupAllowed(target, id) && { catalogWarmup: true }),
        ...(liveCatalogAllowed(target, id) && { catalogLiveTrial: true }),
        ...(liveRecordingAllowed(target, id) && { liveRecording: true }),
        ...(engineRecordingAllowed(id) && { go2rtcRecording: true }),
        ...(archiveRecordingAllowed(target, id) && { archiveRecording: true }),
        ...(sharedPair(configured, target) && { sharedLive: true }),
        ...(supportsTalk(target) && { talk: true }),
        ...(target.label && { displayName: target.label }),
        ...(target.missing && { missingFromAccount: true }),
        archiveLocalPilot: direct && recordings && target.model === 'isa.camera.hlc7' && target.lens === '0' }];
    }));
  }

  async function handleRecording(req, res, url) {
    const route = /^\/api\/live-recordings\/(?:download\/([a-f0-9-]{36})|([a-f0-9]{24})\/(start|stop|status|ticket|release))$/.exec(url.pathname);
    if (!route) return false;
    const [, ticket, camera, action] = route;
    try {
      if (!recordings) throw new DeviceError('unsupported', 404);
      if (url.search || (req.headers.origin && req.headers.origin !== origin)) throw new DeviceError('invalidRequest', 400);
      if (ticket) {
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        const { file, filename } = await recordings.download(ticket);
        try {
          const { size } = await file.stat();
          res.writeHead(200, { ...headers, 'Content-Type': 'video/mp4', 'Content-Length': size,
            'Content-Disposition': 'attachment; filename="' + filename + '"' });
          await pipeline(file.createReadStream({ autoClose: false }), res);
        } finally { await file.close(); }
        return true;
      }
      if (req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['x-camera-action'] !== 'live-recording') throw new DeviceError('invalidRequest', 403);
      const { id, tab, view, generation, audio, mediaMs } = await input(req) ?? {};
      if (![id, tab, view, generation].every(value => typeof value === 'string' && viewId.test(value)) ||
          (action === 'start' && typeof audio !== 'boolean') ||
          (mediaMs !== undefined && (!Number.isSafeInteger(mediaMs) || mediaMs < 0 || mediaMs > 1020000))) {
        throw new DeviceError('invalidRequest', 400);
      }
      const owner = { camera, tab, view, generation };
      const archive = archiveCaptures.get(generation);
      const archiveOwner = archive?.id === camera && archive.view === view && archive.tab === tab;
      let value;
      if (action === 'release') {
        if (archiveOwner) archive.close('recordingArchiveInterrupted');
        value = {};
      } else if (action === 'start') {
        const { sources, revision } = await cameraInventory({ cachedOnly: true });
        const name = [...sources.keys()].find(name => cameraId(name) === camera);
        const target = targetFor(sources.get(name));
        const live = archive ?? recordable.get(generation);
        if (!target || !live?.source.init || live.signal?.aborted || live.interrupted || live.id !== camera || live.view !== view || live.tab !== tab ||
            live.revision !== revision || res.destroyed) {
          throw new DeviceError('recordingSourceChanged', 409);
        }
        if (!archive && archives.has(target.group)) throw new DeviceError('recordingSourceBusy', 409);
        if (archive && mediaMs === undefined) throw new DeviceError('invalidRequest', 400);
        if (archive && archive.activeId !== id) archive.source.canStart(mediaMs);
        value = recordings.start(id, owner, live.source.init, audio, target.group + ':' + target.lens);
        if (archive && archive.activeId !== id && value.state === 'arming') {
          archive.activeId = id;
          archive.source.start(mediaMs);
          archive.touch();
        }
      } else if (action === 'ticket') value = { ticket: recordings.ticket(id, owner) };
      else {
        value = recordings.status(id, owner);
        if (archiveOwner && archive.activeId === id && mediaMs !== undefined) {
          archive.touch();
          archive.source.progress(mediaMs);
        }
        if (action === 'stop') {
          value = recordings.stop(id, owner);
          if (archiveOwner && archive.activeId === id) archive.source.stopped();
        } else value = recordings.status(id, owner);
      }
      send(res, 200, 'application/json', JSON.stringify(value));
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(res, error instanceof DeviceError ? error.status : 503,
        'application/json', JSON.stringify({ error: error instanceof DeviceError ? error.message : 'recordingUnavailable' }));
    }
    return true;
  }

  async function handle(req, res, url) {
    if (await handleRecording(req, res, url)) return true;
    const handler = url.pathname.match(/^\/api\/(?:device-capabilities|devices\/([a-f0-9]{24})\/(step|archive|session|locate|control|talk|power|events|event-image|catalog-warmup|catalog-live|quality)(?:\/(\d{1,10}))?)$/);
    if (!handler) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    let output, target;
    const [, id, action, startText] = handler;
    try {
      const download = action === 'archive' && startText !== undefined && url.searchParams.get('download') === '1';
      const prepare = download && req.method === 'POST';
      const exportDuration = download ? url.searchParams.get('duration') : null;
      if (exportDuration !== null && (!/^[1-9]\d{0,2}$/.test(exportDuration) ||
          Number(exportDuration) > 900 || url.searchParams.getAll('duration').length !== 1)) {
        throw new DeviceError('invalidRequest', 400);
      }
      const nativeToken = req.headers['x-camera-archive-long-native'];
      const longNative = nativeToken !== undefined;
      const scanToken = req.headers['x-camera-archive-scan-four'];
      const scanFour = scanToken !== undefined;
      if (scanFour && (longNative || action !== 'archive' || startText === undefined || download || req.method !== 'GET' ||
          process.env.CAMERA_ARCHIVE_HLC7_SCAN_FOUR !== '1' || !nativeWindowAuthorized(scanToken))) {
        throw new DeviceError('unsupported', 403);
      }
      if (longNative && (action !== 'archive' || startText === undefined || download || req.method !== 'GET' ||
          !nativeWindowAuthorized(nativeToken))) throw new DeviceError('unsupported', 403);
      if (['step', 'locate', 'control', 'talk', 'catalog-warmup', 'catalog-live', 'quality'].includes(action) || action === 'power' && req.method === 'POST') {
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
      const cacheOnly = url.searchParams.has('cacheOnly');
      if (cacheOnly && (action !== 'archive' || startText !== undefined || req.method !== 'GET')) {
        throw new DeviceError('invalidRequest', 400);
      }
      const { sources: configured, issue, revision } = await cameraInventory({ cachedOnly: cacheOnly || action === 'catalog-warmup' ||
        action === 'catalog-live' || action === 'quality' || url.searchParams.has('cached') || (download && !prepare) });
      if (!id) {
        const devices = [...(await capabilities(configured)).values()];
        json({ devices, inventoryAvailable: !issue });
        return true;
      }
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      const name = [...configured.keys()].find(name => cameraId(name) === id);
      target = targetFor(configured.get(name));
      if (action === 'event-image') {
        if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
        const image = await cameraEventImage(target, revision, url.searchParams, abort.signal);
        abort.signal.throwIfAborted();
        send(res, 200, 'image/jpeg', image);
        return true;
      }
      if (action === 'events') {
        if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
        json(await cameraEvents(target, revision, url.searchParams, abort.signal));
        return true;
      }
      if (action === 'power') {
        if (!canSwitchPower(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        if (req.method === 'GET') json(await readPower(target, abort.signal));
        else if (req.method === 'POST') {
          const request = await input(req);
          if (!request || Object.keys(request).length !== 2 || typeof request.on !== 'boolean' ||
              typeof request.expected !== 'boolean') throw new DeviceError('invalidRequest', 400);
          json(await changePower(target, configured, request, abort.signal));
        } else throw new DeviceError('invalidRequest', 405);
        return true;
      }
      if (action === 'quality') {
        if (!target || !hasLiveQuality(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const body = await input(req);
        if (!body || Object.keys(body).length !== 3 || ![body.view, body.tab].every(value => typeof value === 'string' && viewId.test(value)) ||
            !['low', 'high'].includes(body.quality)) throw new DeviceError('invalidRequest', 400);
        const { view, tab, quality } = body;
        const session = sessions.get(target.group);
        const group = shared.get(target.group);
        // Do not rewrite an MP4 recording's codec description mid-file.
        const captures = [...recordable.values()].filter(entry => entry.id === id && entry.view === view && entry.tab === tab);
        if (archives.has(target.group) || captures.some(entry => recordings?.busy(entry.source.generation))) throw new DeviceError('cameraBusy', 409);
        if (group) await group.quality(target, view, tab, abort.signal, quality);
        else {
          if (!session || session.id !== id || session.owner !== view || session.tab !== tab || session.closing || session.revision !== revision) {
            throw new DeviceError('sessionExpired', 410);
          }
          if (session === liveCatalogue) throw new DeviceError('cameraBusy', 409);
          await session.command('quality', { liveQuality: quality }, abort.signal);
        }
        if (!abort.signal.aborted) json({ sent: true });
        return true;
      }
      if (action === 'catalog-live') {
        if (!target || startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const { view, tab } = await input(req) ?? {};
        if (![view, tab].every(value => typeof value === 'string' && viewId.test(value))) throw new DeviceError('invalidRequest', 400);
        const result = await refreshLiveCatalogue(target, id, revision, view, tab, abort.signal);
        if (!abort.signal.aborted) json(result);
        return true;
      }
      if (action === 'catalog-warmup') {
        if (startText !== undefined || url.search || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
        if (!target) throw new DeviceError('unsupported', 404);
        try {
          const result = await warmCatalog(target, id, configured, revision, abort.signal);
          if (!abort.signal.aborted) json(result);
        } catch (error) {
          if (abort.signal.aborted) return true;
          const code = error instanceof DeviceError ? error.message : undefined;
          // A background failure is an advisory result, not a successful
          // refresh. Preserve it in health and advertise the real cooldown.
          if (!['deviceAuthentication', 'deviceAuthResponse', 'profileSignIn', 'profileUnavailable',
            'transport', 'cameraUnavailable'].includes(code)) throw error;
          rememberError(error, abort.signal, target, action, id);
          const key = recordingIndexKey(target, revision);
          const retryAt = Math.max(Date.now() + 15000, backgroundRecovery.retryAt(target), Date.parse(catalogRefresh.state(key).retryAt) || 0);
          const current = indexes.get(key) ?? await catalogDisk.get(key);
          if (!abort.signal.aborted) json({ ...catalogueAttempt(key, current, 'deferred', retryAt), reason: 'connectionCooldown', failure: code });
        }
        return true;
      }
      const review = url.searchParams.get('mode') === 'archive';
      if (action === 'talk') {
        if (!target || !supportsTalk(target)) throw new DeviceError('unsupported', 404);
        if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
        const session = sessions.get(target.group);
        const value = await input(req, talkRequestLimit);
        if (session && value?.action === 'start' && (session === liveCatalogue ||
            otherTalkActive(sessions.values(), session))) {
          throw new DeviceError('cameraBusy', 409);
        }
        json(await talkCommand(session, id, value, abort.signal));
        return true;
      }
      if (!target || !(action === 'step' || action === 'control' ? target.move : action === 'session' ? (review ? target.recordings : target.direct)
        : action === 'locate' ? target.singleSource : target.recordings)) {
        throw new DeviceError('unsupported', 404);
      }
      const indexKey = recordingIndexKey(target, revision);
      function catalogState() {
        return { ...catalogRefresh.state(indexKey),
          catalogScope: createHmac('sha256', groupKey).update(indexKey).digest('hex') };
      }
      // Cache lookups must not run address recovery or acquire a camera lease.
      if (cacheOnly) {
        // Validate this endpoint before reading the disk fallback.
        const cached = cachedCatalog(indexes.get(indexKey), url.searchParams);
        if (cached.catalogStatus !== 'miss' && !cached.partial) json({ ...cached, ...catalogState() });
        else {
          const saved = await catalogDisk.get(indexKey);
          if ((await cameraInventory({ cachedOnly: true })).revision !== revision) {
            throw new DeviceError('sessionExpired', 410);
          }
          const latest = indexes.get(indexKey);
          const index = latest && (!saved || !latest.partial || saved.partial && latest.verifiedAt >= saved.verifiedAt) ? latest : saved;
          json({ ...cachedCatalog(index, url.searchParams), ...catalogState() });
        }
        return true;
      }
      const cachedExport = url.searchParams.has('cached');
      if (cachedExport && (!prepare || url.searchParams.size !== (exportDuration === null ? 2 : 3) ||
          url.searchParams.get('cached') !== '1')) {
        throw new DeviceError('invalidRequest', 400);
      }
      if (!cachedExport && !(download && !prepare)) await prepareTarget(target, configured);
      if (action === 'control') {
        if (startText !== undefined || url.search || !target.direct) throw new DeviceError('invalidRequest', 400);
        const { tab, owner, release } = await input(req) ?? {};
        abort.signal.throwIfAborted();
        if (release !== undefined) {
          const entry = controls.get(target.group);
          if (entry && entry.id === id && entry.tab === tab && entry.owner === owner && entry.ticket === release) {
            clearTimeout(entry.timer);
            controls.delete(target.group);
            entry.trace?.('ticketCancelled');
          }
          json({});
          return true;
        }
        await idleReads.preempt(target.group);
        abort.signal.throwIfAborted();
        await powerJournal.load();
        json({ ticket: prepareControl(target, configured, id, { tab, owner }) });
        return true;
      }
      if (action === 'locate') {
        const issue = await addresses.issue();
        if (issue) throw new DeviceError(issue, 409);
        if (startText !== undefined || req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) {
          throw new DeviceError('invalidRequest', 400);
        }
        const deferred = retryInMs => ({ status: 'deferred', changed: false, addressChanged: false, retryInMs });
        const remaining = addressAttempts.remaining(target.group);
        if (remaining) { json(deferred(remaining)); return true; }
        const result = await exclusive(target, abort.signal, async () => {
          const retryInMs = addressAttempts.reserve(target.group);
          if (retryInMs) return deferred(retryInMs);
          await waitCamera(target.did, configured, abort.signal);
          const { host } = JSON.parse(await runTool(target, 'locate', {}, abort.signal));
          abort.signal.throwIfAborted();
          if (!privateAddress(host)) throw new DeviceError('addressLookupFailed');
          const currentSources = await readEngineStreams({ signal: abort.signal });
          abort.signal.throwIfAborted();
          const moved = host !== (target.connect || target.host);
          if (!currentSources || target.unprojected) {
            if (moved) await addresses.save(target, host);
            return { changed: moved, addressChanged: moved };
          }
          try {
            const updated = await applyCameraAddress(configured, currentSources, target, host, target.connect, updateSource, streams,
              moved ? () => addresses.save(target, host) : undefined,
              recovery.transaction(target, host, target.connect ?? target.host));
            return { changed: moved || updated, addressChanged: moved };
          } catch { throw await addressFailure(target); }
        });
        json(result);
        return true;
      }
      const owner = url.searchParams.get('view');
      if (owner !== null && !/^[a-f0-9-]{36}$/.test(owner)) throw new DeviceError('invalidRequest', 400);
      if (action === 'session') {
        if (req.method !== 'GET' || startText !== undefined || !owner) throw new DeviceError('invalidRequest', 405);
        await startSession(target, configured, id, owner, abort.signal, review,
          (kind, bytes) => writeVideo(res, kind, bytes), () => {
            res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
            res.flushHeaders();
          });
        return true;
      }
      let active = sessions.get(target.group);
      for (let attempt = 0; action === 'step' && owner && !active && !shared.has(target.group) && attempt < 10; attempt++) {
        await delay(150, undefined, { signal: abort.signal });
        active = sessions.get(target.group);
      }
      const session = active?.id === id && active.owner === owner ? active : undefined;
      if (session && session === liveCatalogue && startText !== undefined) {
        throw new DeviceError('cameraBusy', 409);
      }
      if (action === 'step') {
        const body = await input(req);
        if (!body || !directions.has(body.direction)) throw new DeviceError('invalidRequest', 400);
        const sharedSession = owner && shared.get(target.group);
        if (owner && !session && !sharedSession) throw new DeviceError('cameraBusy', 409);
        if (Date.now() - (motorTimes.get(target.group) ?? 0) < 220) throw new DeviceError('cameraBusy', 429);
        motorTimes.set(target.group, Date.now());
        if (sharedSession) await sharedSession.step(target, owner, abort.signal, body.direction);
        else if (owner) await currentSession(target, session, id, owner).command('step', { direction: body.direction }, abort.signal);
        else await exclusive(target, abort.signal, async () => {
          await waitCamera(target.did, configured, abort.signal);
          await runTool(target, 'step', { direction: body.direction }, abort.signal);
        });
        json({ sent: true });
        return true;
      }

      let index = indexes.get(indexKey);
      async function refreshIndex(start, refresh = false) {
        await idleReads.preempt(target.group);
        abort.signal.throwIfAborted();
        const foreground = start !== undefined || url.searchParams.has('at');
        const result = await catalogRefresh.refresh(indexKey, abort.signal, {
          foreground, cancelWhenUnobserved: !owner,
          read: (signal, onPromote) => archives.run(target.group, signal, async () => {
            if (owner) currentSession(target, session, id, owner);
            if (session?.recordingSource && recordings.busy(session.recordingSource.generation)) {
              throw new DeviceError('cameraInUse', 409);
            }
            const latest = indexes.get(indexKey);
            if (start !== undefined ? !needsPlaybackCatalog(latest, start, indexes.needsRefresh)
              : latest && (!refresh || latest !== index) && !indexes.needsRefresh(latest)) {
              return { value: latest, partial: latest.partial };
            }
            const entries = owner ? await session.command('catalog', {}, signal)
              : JSON.parse(await exclusive(target, signal, async () => {
                await waitCamera(target.did, configured, signal);
                const result = await runTool(target, 'catalog', {}, signal);
                signal.throwIfAborted();
                backgroundRecovery.authenticated(target);
                return result;
              }));
            signal.throwIfAborted();
            if ((await cameraInventory({ cachedOnly: true })).revision !== revision) {
              throw new DeviceError('sessionExpired', 410);
            }
            signal.throwIfAborted();
            if (owner) currentSession(target, session, id, owner);
            const value = indexes.replace(indexKey, entries);
            void catalogDisk.remember(indexKey, value);
            return { value, partial: entries.partial };
          }, { catalogue: !foreground, onPromote }),
          fallback(error) {
            if (error?.status < 500) throw error;
            const previous = error ? indexes.stale(indexKey) : indexes.get(indexKey);
            if (previous) return previous;
            if (error instanceof SyntaxError) throw new DeviceError('archiveCatalogInvalid');
            throw error ?? new DeviceError('archiveUnavailable');
          },
        });
        if ((await cameraInventory({ cachedOnly: true })).revision !== revision) {
          throw new DeviceError('sessionExpired', 410);
        }
        if (owner) currentSession(target, session, id, owner);
        return result;
      }
      if (startText !== undefined) {
        if (owner) currentSession(target, session, id, owner);
        const start = Number(startText);
        if (req.method === 'GET' && !download && url.searchParams.has('continuous')) {
          // Reject invalid flags, offsets and speeds before querying the card.
          const { continuous } = playbackOptions(url.searchParams, 900);
          if (continuous && needsPlaybackCatalog(index, start, indexes.needsRefresh)) {
            index = await refreshIndex(start);
          }
        }
        const clip = index?.starts.get(start);
        if (!clip || (exportDuration !== null && clip.duration !== Number(exportDuration))) {
          throw new DeviceError('clipMissing', 404);
        }
        indexes.touch(indexKey, index);
        const key = indexKey + ':' + start + ':' + clip.duration;
        const cached = files.get(key);
        if (cachedExport && !cached) throw new DeviceError('exportNeedsReader', 409);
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
          if (!cached) await archives.run(target.group, abort.signal, async () => {
            if (owner) currentSession(target, session, id, owner);
            if (files.get(key)) return;
            const capture = await files.begin(key);
            if (!capture) throw new DeviceError('archiveCapacity', 503);
            let format, report;
            let offset = '0', bytes = 0, last = 0;
            try {
              await readClip(target, configured, id, owner, session, clip, { speed: 1, offset: 0 }, abort.signal, (kind, part, pipeSignal) => {
                abort.signal.throwIfAborted();
                if (kind === 'F') {
                  [format, offset = '0'] = part.toString('ascii').split('\t');
                  if (!videoType.test(format) || !/^\d{1,6}$/.test(offset)) throw new DeviceError('clipIncomplete');
                } else if (kind === 'M' && format) {
                  bytes += part.length;
                  if (Date.now() - last >= 350) {
                    if (res.writableLength > 32768) throw new DeviceError('timedOut', 504);
                    notify({ phase: 'reading', bytes });
                    last = Date.now();
                  }
                  return capture.append(part, pipeSignal);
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
        const { continuous, framed, receipt, speed, offset } = playbackOptions(url.searchParams, clip.duration);
        if (scanFour && (!owner || !continuous || !framed || receipt || speed !== 4 || offset ||
            target.model !== 'isa.camera.hlc7' || target.lens !== '0')) throw new DeviceError('unsupported', 403);
        if (longNative && (!owner || !continuous || !framed ||
            speed !== 1 || offset || clip.duration > 660 || target.model !== 'isa.camera.hlc7' || target.lens !== '0' ||
            process.env.CAMERA_ARCHIVE_SOURCE_CLOCK !== '1' || process.env.CAMERA_ARCHIVE_HLC7_NATIVE_WINDOW !== '1' ||
            process.env.CAMERA_ARCHIVE_HLC7_OPEN_END === '1' || process.env.CAMERA_ARCHIVE_HLC7_STAY === '1')) {
          throw new DeviceError('unsupported', 403);
        }
        if (req.headers['x-camera-archive-rate-probe'] === '1') {
          if (process.env.CAMERA_ARCHIVE_HLC7_RATE_PROBE !== '1' || target.model !== 'isa.camera.hlc7' ||
              owner || speed !== 1 || offset !== 0 || !framed || clip.duration < 30) {
            throw new DeviceError('unsupported', 400);
          }
          const result = await archives.run(target.group, abort.signal, () => readClip(target, configured, id, null, undefined,
            clip, { speed: 1, offset: 0, rateProbe: true }, abort.signal, () => {}, () => {}));
          if (!result || !Array.isArray(result.samples) || result.samples.length > 4) throw new DeviceError('clipIncomplete');
          json(result);
          return true;
        }
        if (!continuous && !offset && speed === 1 && cached) {
          await writeMedia(res, req, files, cached, start, name, headers, false, abort.signal);
          return true;
        }
        const { clientRate, readSpeed } = archiveReadPolicy(target.model, speed, scanFour);
        const companion = req.headers['x-camera-archive-companion'] === '1' && owner && framed && continuous && speed === 1;
        const captureTab = req.headers['x-camera-capture-tab'];
        const recordArchive = archiveRecordingAllowed(target, id) && typeof captureTab === 'string' &&
          viewId.test(captureTab) && owner && framed && speed === 1 && !companion && !scanFour && !longNative &&
          (!req.headers.origin || req.headers.origin === origin);
        const trace = (companion || process.env.CAMERA_ARCHIVE_DIAGNOSTICS === '1') && req.headers['x-camera-archive-trace'] === '1'
          ? { started: performance.now() } : undefined;
        output = archiveOutput(res, headers, framed, receipt);
        await archives.run(target.group, abort.signal, async () => {
          if (trace) trace.queuedMs = Math.round(performance.now() - trace.started);
          if (owner) currentSession(target, session, id, owner);
          const capture = speed === 1 && !continuous && !offset && !files.get(key) ? await files.begin(key) : null;
          const run = continuous ? archiveRun(index, clip, longNative ? 660 : 300) : null;
          const scanBoundary = scanFour && run && !index.stale
            ? index.ordered.find(entry => entry.start === run.end)
            : undefined;
          let report;
          let received = false;
          let recording;
          try {
            const rolling = process.env.CAMERA_ARCHIVE_ROLLING === '1';
            const planWindow = rolling || trace
              ? (declaredEnd, endType) => planArchiveWindow(index, run, { rolling: rolling || companion, speed: readSpeed, declaredEnd, endType }) : undefined;
            const sourceClock = speed === 1 && continuous && target.model === 'isa.camera.hlc7' &&
              process.env.CAMERA_ARCHIVE_SOURCE_CLOCK === '1';
            const openEnded = process.env.CAMERA_ARCHIVE_HLC7_OPEN_END === '1';
            const stayInArchive = process.env.CAMERA_ARCHIVE_HLC7_STAY === '1';
            const nativeWindow = sourceClock && framed && !offset && !openEnded && !stayInArchive &&
              process.env.CAMERA_ARCHIVE_HLC7_NATIVE_WINDOW === '1';
            const normalizeMedia = nativeWindow && process.env.CAMERA_ARCHIVE_HLC7_MEDIA_VALIDATION === '1';
            const continuation = await readClip(target, configured, id, owner, session, clip, {
              offset, speed: readSpeed, following: run?.following, ...(trace && { diagnostics: true }),
              ...(scanFour && { scanFour: true, scanBoundary }), ...(sourceClock && { sourceClock,
                hlc7OpenEnded: openEnded, hlc7StayInArchive: stayInArchive, nativeWindow,
                normalizeMedia, coverage: Boolean(companion), epochs: Boolean(companion && normalizeMedia && process.env.CAMERA_ARCHIVE_HLC7_EPOCHS === '1'), ...(longNative && { longNative: true }),
              }),
            },
              abort.signal, (kind, part, pipeSignal, openMs) => {
                if (kind === 'F') {
                  const format = part.toString('ascii');
                  const mime = format.split('\t', 1)[0];
                  if (recordArchive && videoType.test(mime) && mime !== 'video/mp4' && archiveCaptures.size < 2) {
                    recording = attachArchiveCapture(res, id, owner, captureTab, revision);
                    recording.source.receive('F', Buffer.from(mime, 'ascii'));
                  }
                  output.format(format, { run, openMs, planWindow, trace, clientRate: continuous && clientRate,
                    recordingGeneration: recording?.source.generation });
                  return;
                }
                if (kind !== 'M') return;
                if (res.writableLength > mediaQueueLimit || res.destroyed) throw new DeviceError('cameraUnavailable');
                received ||= part.length > 0;
                capture?.append(part);
                if (recording) {
                  recording.source.receive('M', part);
                  recording.touch();
                }
                return output.media(part, pipeSignal);
              }, value => { report = value; });
            abort.signal.throwIfAborted();
            if (!output.type || !received) throw new DeviceError('clipIncomplete');
            const downloadable = await saveCapture(capture, clip, output.type, output.offset, report, abort.signal);
            output.report(report);
            output.end(undefined, continuation, downloadable);
          } catch (error) {
            if (abort.signal.aborted) recording?.interrupt();
            else recording?.close('recordingArchiveInterrupted');
            output.report(report);
            throw error;
          } finally {
            await capture?.discard();
          }
        });
        return true;
      }

      const refresh = url.searchParams.get('refresh') === '1';
      const instant = url.searchParams.get('at');
      if (instant !== null && (!/^\d{1,10}$/.test(instant) || +instant <= 0 || +instant > 0xffffffff)) {
        throw new DeviceError('invalidRequest', 400);
      }
      if (owner) currentSession(target, session, id, owner);
      if (indexes.needsRefresh(index) || refresh) index = await refreshIndex(undefined, refresh);
      if (abort.signal.aborted) return true;
      indexes.touch(indexKey, index);
      json({ ...catalogDay(index, url.searchParams.get('date'), instant === null ? undefined : Number(instant)),
        ...catalogState() });
    } catch (error) {
      const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
      rememberError(error, abort.signal, target, action, id);
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        if (output) output.end(code);
        else res.end();
      } else if (!res.destroyed && !res.writableEnded) json({ error: code }, error instanceof DeviceError ? error.status : 502);
    }
    return true;
  }
  function attachRecordingSource(id, view, tab, signal, revision) {
    const source = liveRecordingSource();
    const { generation } = source;
    recordable.set(generation, { source, id, view, tab, signal, revision });
    function close() {
      recordable.delete(generation);
      recordings.end(generation, 'sourceClosed');
    }
    return { source, close, receive(kind, bytes) {
      const received = source.receive(kind, bytes);
      if (received === 'init') return { generation, audio: Boolean(source.init.audio) };
      if (received === 'fragment') recordings.receive(generation, bytes);
      else if (received === 'invalid' || received === 'reconfigure') recordings.end(generation, 'recordingMediaInvalid');
    } };
  }

  function attachArchiveCapture(res, id, view, tab, revision) {
    const source = archiveRecordingSource(bytes => recordings.receive(source.generation, bytes),
      reason => recordings.end(source.generation, reason));
    let touched = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - touched >= 45000) close('recordingArchiveInterrupted');
    }, 5000).unref();
    let interrupted;
    function close(reason) {
      clearInterval(timer);
      clearTimeout(interrupted);
      archiveCaptures.delete(source.generation);
      recordings.end(source.generation, reason);
    }
    const capture = { id, view, tab, revision, source, close, activeId: undefined, get interrupted() { return Boolean(interrupted); },
      touch() { touched = Date.now(); },
      interrupt() { interrupted ??= setTimeout(() => close('recordingArchiveInterrupted'), 2500).unref(); } };
    archiveCaptures.set(source.generation, capture);
    res.once('close', () => { if (!res.writableFinished) capture.interrupt(); });
    return capture;
  }

  async function recordEngineStream(id, view, tab, signal) {
    if (!engineRecordingAllowed(id)) return;
    const { sources, revision } = await cameraInventory({ cachedOnly: true });
    if (signal.aborted || !revision || ![...sources.keys()].some(name => cameraId(name) === id)) return;
    return attachRecordingSource(id, view, tab, signal, revision);
  }

  async function streamLive(id, owner, signal, onLive, ticket, dual, tab, liveQuality) {
    let recording, target;
    let firstFragmentAt, lastFragmentAt, fragments = 0;
    const startedAt = performance.now();
    const observe = (kind, bytes) => {
      const result = onLive(kind, bytes);
      if (kind === 'M' && bytes.toString('ascii', 4, 8) === 'moof') {
        lastFragmentAt = performance.now();
        firstFragmentAt ??= lastFragmentAt;
        fragments++;
      }
      return result;
    };
    try {
      const { sources: configured, issue, revision } = await cameraInventory();
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      const name = [...configured.keys()].find(name => cameraId(name) === id);
      target = targetFor(configured.get(name));
      if (!target?.direct) throw new DeviceError('unsupported', 404);
      if (liveQuality && !hasLiveQuality(target)) throw new DeviceError('unsupported', 404);
      await prepareTarget(target, configured);
      signal.throwIfAborted();
      let display = observe;
      if (tab && liveRecordingAllowed(target, id)) {
        recording = attachRecordingSource(id, owner, tab, signal, revision);
        display = (kind, bytes) => {
          const info = recording.receive(kind, bytes);
          if (info) onLive('G', Buffer.from(JSON.stringify(info)));
          return observe(kind, bytes);
        };
      }
      if (dual) {
        if (ticket || !sharedPair(configured, target)) throw new DeviceError('unsupported', 404);
        await sharedStream(target, configured, owner, tab, signal, display, liveQuality);
      } else await startSession(target, configured, id, owner, signal, false, display, undefined,
        { ticket, tab, revision, recordingSource: recording?.source, liveQuality });
    } catch (error) {
      const media = fragments ? { fragments, firstFragmentMs: Math.round(firstFragmentAt - startedAt),
        mediaSpanMs: Math.round(lastFragmentAt - firstFragmentAt),
        lastFragmentAgoMs: Math.round(performance.now() - lastFragmentAt) } : undefined;
      rememberError(error, signal, target, dual ? 'sharedLive' : 'live', id, media);
      throw error;
    } finally {
      recording?.close();
    }
  }

  function identities(sources) {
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
      sessions: sessions.size + shared.size, processes: activeWorkers(), cameraLeases: busy.size, controlReservations: controls.size,
      archiveRequests: archives.size,
      archiveCache: files.health(),
      configuredChannels: sources.size, directChannels: [...sources.values()].filter(supportsDirect).length,
      liveClients: live.size,
      recentSignInFailure: recentErrors.findLast(error => error.code === 'profileSignIn')?.at ?? null,
      recentErrors: [...recentErrors],
      ...(traceHandoffs && { handoffs }),
    };
  }

  async function drain() {
    for (const archive of archiveCaptures.values()) archive.close('serviceStopping');
    const saving = recordings?.drain();
    archives.close();
    const warming = idleReads.close();
    catalogRefresh.close();
    eventRefresh.close();
    eventImageRefresh.close();
    eventImageRefs.clear();
    eventImages.clear();
    eventImageBytes = 0;
    for (const reservation of controls.values()) clearTimeout(reservation.timer);
    controls.clear();
    const deadline = Date.now() + 8000;
    while ((activeWorkers() || archives.size) && Date.now() < deadline) await delay(100);
    await stopWorkers();
    await warming;
    if (saving) await Promise.race([saving, delay(6000, undefined, { ref: false })]);
    await files.close();
    await catalogDisk.drain();
    indexes.clear();
  }

  return { handle, holdLive, streamLive, recordEngineStream, identities, capabilities, health, drain };
}
