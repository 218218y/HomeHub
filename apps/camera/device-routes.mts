// The camera device API: checks a request, finds its camera, and hands it to the handler of its action.
import { createHmac } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { validAngle } from './angle-rules.mts';
import type { archiveQueue } from './archive-queue.mts';
import { requireArchiveSession } from './archive-request.mts';
import type { createCameraEvents } from './camera-events.mts';
import { canSwitchPower, hasCameraSettings, hasLiveQuality, type createCameraPower } from './camera-power.mts';
import { otherTalkActive, supportsTalk, talkCommand, talkRequestLimit } from './camera-talk.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import type { CameraAddressing } from './device-addressing.mts';
import type { ArchiveReply, createArchiveRoutes } from './device-archive-routes.mts';
import type { createCatalogRefresh } from './device-catalog-refresh.mts';
import type { RememberError } from './device-failures.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import type { LiveSessions } from './device-live.mts';
import type { CameraOccupancy } from './device-occupancy.mts';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';
import type { createRecordingRoutes } from './device-recording-routes.mts';
import {
  directions,
  groupKey,
  input,
  motorStepGate,
  nativeWindowAuthorized,
  targetFor,
  viewId,
  type Reply,
  type Send,
} from './device-request.mts';
import { cameraRules, cameraRuleKey } from './camera-rules.mts';
import { validSettingChange, type createCameraSettings } from './device-settings.mts';
import { runTool } from './device-tool.mts';
import type { idleCatalog } from './idle-catalog.mts';
import { leaseCheckMs } from './live-socket.mts';
import { cachedCatalog } from './recording-catalog.mts';
import { recordingIndexKey, type createRecordingCatalogService } from './recording-catalog-service.mts';

type Sources = Inventory['sources'];
interface DeviceRoutesOptions {
  occupancy: CameraOccupancy;
  addressing: CameraAddressing;
  live: LiveSessions;
  power: ReturnType<typeof createCameraPower>;
  settings: ReturnType<typeof createCameraSettings>;
  events: ReturnType<typeof createCameraEvents<CameraTarget>>;
  archives: ReturnType<typeof archiveQueue>;
  catalogs: ReturnType<typeof createRecordingCatalogService>;
  idleReads: ReturnType<typeof idleCatalog>;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  catalogRefresh: ReturnType<typeof createCatalogRefresh>;
  recordingRoutes: ReturnType<typeof createRecordingRoutes>;
  serveArchive: ReturnType<typeof createArchiveRoutes>;
  rememberError: RememberError;
  preparePowerChange: (
    target: CameraTarget,
    configured: Sources,
    request: { on: boolean },
    signal: AbortSignal,
  ) => Promise<void>;
  capabilities: (configured: Sources) => Promise<Map<string, object>>;
  cameraId: (name: string) => string;
  send: Send;
  headers: OutgoingHttpHeaders;
  origin: string;
}
// One request, after its method and form were checked and its camera was looked up.
interface DeviceCall {
  req: IncomingMessage;
  res: Reply;
  url: URL;
  abort: AbortController;
  id: string;
  name: string;
  target: CameraTarget | null;
  configured: Sources;
  revision: string | undefined;
  startText: string | undefined;
  json: (data: unknown, code?: number) => void;
}
type CameraCall = DeviceCall & { target: CameraTarget };
type Archive = ReturnType<typeof archiveOptions>;

const matcher =
  /^\/api\/(?:device-capabilities|devices\/([a-f0-9]{24})\/(step|angle|archive|session|locate|control|talk|power|settings|events|event-image|catalog-warmup|quality)(?:\/(\d{1,10}))?)$/;
const commands = new Set(['step', 'angle', 'locate', 'control', 'talk', 'catalog-warmup', 'quality']);
// These answer from what is known already. They never start the native program to list the cameras.
const cachedActions = new Set(['catalog-warmup', 'quality']);
const hasBody = (req: IncomingMessage) =>
  Boolean(req.headers['transfer-encoding']) || Number(req.headers['content-length'] || 0) !== 0;

function plainRequest({ startText, url }: DeviceCall) {
  if (startText !== undefined || url.search) throw new DeviceError('invalidRequest', 400);
}

// What a request for a recording asks for, and whether this caller may ask for it.
function archiveOptions(req: IncomingMessage, url: URL, action: string, startText: string | undefined) {
  const clip = action === 'archive' && startText !== undefined;
  const download = clip && url.searchParams.get('download') === '1';
  const prepare = download && req.method === 'POST';
  const exportDuration = download ? url.searchParams.get('duration') : null;
  if (
    exportDuration !== null &&
    (!/^[1-9]\d{0,2}$/.test(exportDuration) ||
      Number(exportDuration) > 900 ||
      url.searchParams.getAll('duration').length !== 1)
  )
    throw new DeviceError('invalidRequest', 400);
  const nativeToken = req.headers['x-camera-archive-long-native'];
  const longNative = nativeToken !== undefined;
  const scanToken = req.headers['x-camera-archive-scan-four'];
  const scanFour = scanToken !== undefined;
  const playback = clip && !download && req.method === 'GET';
  if (
    scanFour &&
    (longNative || !playback || process.env.CAMERA_ARCHIVE_HLC7_SCAN_FOUR !== '1' || !nativeWindowAuthorized(scanToken))
  )
    throw new DeviceError('unsupported', 403);
  if (longNative && (!playback || !nativeWindowAuthorized(nativeToken))) throw new DeviceError('unsupported', 403);
  return { download, prepare, exportDuration, longNative, scanFour };
}

// A change comes only from this site, and names its action in a header that another site cannot send.
function checkMethod(req: IncomingMessage, action: string, prepare: boolean, origin: string) {
  const changing = commands.has(action) || (['power', 'settings'].includes(action) && req.method === 'POST');
  if (changing) {
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-camera-action'] !== action)
      throw new DeviceError('invalidRequest', 403);
  } else if (prepare) {
    if (req.headers.origin !== origin || req.headers['x-camera-action'] !== 'download')
      throw new DeviceError('invalidRequest', 403);
    if (hasBody(req)) throw new DeviceError('invalidRequest', 400);
  } else if (!(req.method === 'GET' || req.method === 'HEAD')) {
    throw new DeviceError('invalidRequest', 405);
  }
}

function supportsAction(target: CameraTarget, action: string, review: boolean) {
  if (['step', 'angle', 'control'].includes(action)) return target.move;
  if (action === 'session') return review ? target.recordings : target.direct;
  if (action === 'locate') return target.singleSource;
  return target.recordings;
}

/** Failures of the connection itself: another lens of the same camera would meet them too. */
const connectionFailures = new Set([
  'deviceAuthentication',
  'deviceAuthResponse',
  'profileSignIn',
  'profileUnavailable',
  'transport',
  'addressConflict',
  'cameraUnavailable',
]);

export function createDeviceRoutes({
  occupancy: { sessions, shared, exclusive, waitCamera, prepareControl, releaseControl },
  addressing: { addresses, attempts: addressAttempts, locate, prepareTarget },
  live: { startSession },
  power,
  settings,
  events,
  archives,
  catalogs,
  idleReads,
  backgroundRecovery,
  catalogRefresh,
  recordingRoutes,
  serveArchive,
  rememberError,
  preparePowerChange,
  capabilities,
  cameraId,
  send,
  headers,
  origin,
}: DeviceRoutesOptions) {
  const motorSteps = motorStepGate();

  // The page that asks for the card work closes its own picture first, and the camera needs a moment to notice.
  async function emptyCamera(target: CameraTarget, configured: DeviceCall['configured'], signal: AbortSignal) {
    const ends = Date.now() + 6000;
    for (;;) {
      try {
        return await preparePowerChange(target, configured, { on: false }, signal);
      } catch (error) {
        const inUse = error instanceof DeviceError && error.message === 'cameraInUse';
        if (!inUse || Date.now() >= ends) throw error;
        await delay(300, undefined, { signal });
      }
    }
  }

  // Actions that need no address and no lease of their own. A target of null means an unknown camera.
  const immediate: Record<string, (call: DeviceCall) => Promise<void>> = {
    async 'event-image'({ req, res, url, target, revision, startText, abort }) {
      if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
      const image = await events.image(target, revision!, url.searchParams, abort.signal);
      abort.signal.throwIfAborted();
      send(res, 200, 'image/jpeg', image);
    },

    async events({ req, url, target, revision, startText, abort, json }) {
      if (req.method !== 'GET' || startText !== undefined) throw new DeviceError('invalidRequest', 400);
      json(await events.events(target, revision!, url.searchParams, abort.signal));
    },

    async power(call) {
      const { req, target, configured, abort, json } = call;
      if (!target || !canSwitchPower(target)) throw new DeviceError('unsupported', 404);
      plainRequest(call);
      if (req.method === 'GET') json(await power.readPower(target, abort.signal));
      else if (req.method === 'POST') {
        const request = await input(req);
        if (
          !request ||
          Object.keys(request).length !== 2 ||
          typeof request.on !== 'boolean' ||
          typeof request.expected !== 'boolean'
        )
          throw new DeviceError('invalidRequest', 400);
        json(
          await settings.changeSetting(target, () =>
            power.changePower(target, request, abort.signal, (device, change, signal) =>
              preparePowerChange(device, configured, change, signal),
            ),
          ),
        );
      } else throw new DeviceError('invalidRequest', 405);
    },

    async settings(call) {
      const { req, target, abort, json } = call;
      if (!target || !hasCameraSettings(target)) throw new DeviceError('unsupported', 404);
      plainRequest(call);
      if (req.method === 'GET') {
        const report = await settings.read(target, abort.signal);
        const schedule = await cameraRules(target.did).catch(() => null);
        json(schedule ? { ...report, schedule } : report);
      } else if (req.method === 'POST') {
        const request = await input(req, 2048);
        if (request?.schedule) {
          const report = await settings.read(target, abort.signal);
          abort.signal.throwIfAborted();
          const schedule = await cameraRules(
            target.did,
            request.schedule,
            Array.isArray(report.writable) ? report.writable : [],
          );
          if (!schedule) throw new DeviceError('unsupported', 409);
          return json({ schedule });
        }
        if (request?.automatic) {
          if (
            request.automatic !== cameraRuleKey(target.did) ||
            !Number.isSafeInteger(request.until) ||
            request.until <= Date.now() ||
            request.until > Date.now() + 5000 ||
            !['humanTracking', 'motionTracking'].includes(request.setting)
          )
            throw new DeviceError('invalidRequest', 409);
          delete request.automatic;
          delete request.until;
        }
        if (request && typeof request === 'object' && Object.hasOwn(request, 'action')) {
          abort.signal.throwIfAborted();
          const result = await settings.storage(target, request, async execute => {
            await emptyCamera(target, call.configured, abort.signal);
            const lifetime = AbortSignal.timeout(30000);
            return exclusive(target, lifetime, async () => {
              const admission = AbortSignal.any([abort.signal, lifetime]);
              await waitCamera(target.did, call.configured, admission);
              admission.throwIfAborted();
              try {
                return await execute();
              } finally {
                // Even a lost acknowledgement may mean the card was formatted.
                if (request.action === 'format')
                  await catalogs.forget(
                    [...new Set([target.lens, '0', '1'])].map(lens =>
                      recordingIndexKey({ ...target, lens }, call.revision),
                    ),
                  );
              }
            });
          });
          json(result);
          return;
        }
        if (!validSettingChange(request)) throw new DeviceError('invalidRequest', 400);
        abort.signal.throwIfAborted();
        json(await settings.write(target, request));
      } else throw new DeviceError('invalidRequest', 405);
    },

    async quality(call) {
      const { req, id, target, revision, abort, json } = call;
      if (!target || !hasLiveQuality(target)) throw new DeviceError('unsupported', 404);
      plainRequest(call);
      const body = await input(req);
      if (
        !body ||
        Object.keys(body).length !== 3 ||
        ![body.view, body.tab].every(value => typeof value === 'string' && viewId.test(value)) ||
        !['low', 'high'].includes(body.quality)
      )
        throw new DeviceError('invalidRequest', 400);
      const { view, tab, quality } = body;
      const session = sessions.get(target.group);
      const group = shared.get(target.group);
      if (archives.has(target.group) || recordingRoutes.recordingView(id, view, tab))
        throw new DeviceError('cameraBusy', 409);
      if (group) await group.quality(target, view, tab, abort.signal, quality);
      else {
        if (
          !session ||
          session.id !== id ||
          session.owner !== view ||
          session.tab !== tab ||
          session.closing ||
          session.revision !== revision
        ) {
          throw new DeviceError('sessionExpired', 410);
        }
        await session.command('quality', { liveQuality: quality }, abort.signal);
      }
      if (!abort.signal.aborted) json({ sent: true });
    },

    async 'catalog-warmup'(call) {
      const { req, id, target, configured, revision, abort, json } = call;
      plainRequest(call);
      if (hasBody(req)) throw new DeviceError('invalidRequest', 400);
      // The list of cameras changes together with the account. It is read again, and this read waits for it.
      const waitForInventory = () => {
        void cameraInventory();
        const retryInMs = 15000;
        const nextAllowedAt = new Date(Date.now() + retryInMs).toISOString();
        json({ status: 'deferred', checkedAt: null, nextAllowedAt, retryInMs, lastRefresh: null });
      };
      if (!revision) return waitForInventory();
      if (!target) throw new DeviceError('unsupported', 404);
      try {
        const result = await catalogRefresh.warmCatalog(target, id, configured, revision, abort.signal);
        if (!abort.signal.aborted) json(result);
      } catch (error) {
        if (abort.signal.aborted) return;
        // A background failure is an advisory result, not a successful
        // refresh. Preserve it in health and advertise the real cooldown.
        // The caller's own mistakes and unexpected errors stay errors.
        if (!(error instanceof DeviceError)) throw error;
        const code = error.message;
        if (code === 'sessionExpired') return waitForInventory();
        if (error.status < 500) throw error;
        rememberError(error, abort.signal, target, 'catalog-warmup', id);
        const key = recordingIndexKey(target, revision);
        const retryAt = Math.max(
          Date.now() + 15000,
          backgroundRecovery.retryAt(target),
          Date.parse(catalogs.state(key).retryAt ?? '') || 0,
        );
        const current = await catalogs.current(key);
        if (!abort.signal.aborted)
          json({
            ...catalogs.attempt(key, current, 'deferred', retryAt),
            // Without a connection every lens of the camera waits; a card that cannot be read delays only itself.
            ...(connectionFailures.has(code) && { reason: 'connectionCooldown' }),
            failure: code,
          });
      }
    },

    async talk(call) {
      const { req, id, target, abort, json } = call;
      if (!target || !supportsTalk(target)) throw new DeviceError('unsupported', 404);
      plainRequest(call);
      const session = sessions.get(target.group);
      const value = await input(req, talkRequestLimit);
      if (session && value?.action === 'start' && otherTalkActive(sessions.values(), session))
        throw new DeviceError('cameraBusy', 409);
      json(await talkCommand(session, id, value, abort.signal));
    },
  };

  // Cache lookups must not run address recovery or acquire a camera lease.
  async function answerFromCache({ url, revision, json }: CameraCall, indexKey: string) {
    const catalogState = () => ({
      ...catalogs.state(indexKey),
      catalogScope: createHmac('sha256', groupKey).update(indexKey).digest('hex'),
    });
    // Validate this endpoint before reading the disk fallback.
    const cached = cachedCatalog(catalogs.get(indexKey), url.searchParams);
    if (cached.catalogStatus !== 'miss' && !('partial' in cached && cached.partial))
      return json({ ...cached, ...catalogState() });
    const index = await catalogs.current(indexKey);
    if ((await cameraInventory({ cachedOnly: true })).revision !== revision)
      throw new DeviceError('sessionExpired', 410);
    json({ ...cachedCatalog(index, url.searchParams), ...catalogState() });
  }

  async function control(call: CameraCall) {
    const { req, id, target, configured, abort, json } = call;
    plainRequest(call);
    if (!target.direct) throw new DeviceError('invalidRequest', 400);
    const { tab, owner, release } = (await input(req)) ?? {};
    abort.signal.throwIfAborted();
    if (release !== undefined) {
      releaseControl(target, id, { tab, owner, ticket: release });
      return json({});
    }
    await idleReads.preempt(target.group, 'fastVideo');
    abort.signal.throwIfAborted();
    await power.load();
    json({ ticket: prepareControl(target, configured, id, { tab, owner }) });
  }

  async function lookUp({ req, url, target, configured, startText, abort, json }: CameraCall) {
    const repair = url.searchParams.get('repair') === 'engine' && [...url.searchParams].length === 1;
    if (url.search && !repair) throw new DeviceError('invalidRequest', 400);
    if (repair && !target.engineSource) throw new DeviceError('unsupported', 404);
    const issue = await addresses.issue();
    if (issue) throw new DeviceError(issue, 409);
    if (startText !== undefined || hasBody(req)) throw new DeviceError('invalidRequest', 400);
    const deferred = (retryInMs: number) => ({
      status: 'deferred',
      changed: false,
      addressChanged: false,
      retryInMs,
    });
    const remaining = addressAttempts.remaining(target.group);
    if (remaining) return json(deferred(remaining));
    json(
      await exclusive(target, abort.signal, async () => {
        const retryInMs = addressAttempts.reserve(target.group);
        if (retryInMs) return deferred(retryInMs);
        await waitCamera(target.did, configured, abort.signal);
        return locate(target, configured, abort.signal, repair);
      }),
    );
  }

  function writeVideo(response: Reply, kind: string, bytes: Buffer) {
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

  async function openSession(
    { req, res, id, target, configured, startText, abort }: CameraCall,
    owner: string | null,
    review: boolean,
  ) {
    if (req.method !== 'GET' || startText !== undefined || !owner) throw new DeviceError('invalidRequest', 405);
    let alive: NodeJS.Timeout | undefined;
    res.once('close', () => clearInterval(alive));
    await startSession(
      target,
      configured,
      id,
      owner,
      abort.signal,
      review,
      (kind, bytes) => writeVideo(res, kind, bytes),
      () => {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
        res.flushHeaders();
        // The gateway ends an answer that stays silent for 65 seconds, and a
        // write is also what reveals a reader that vanished from the network.
        alive = setInterval(() => res.write('\n'), leaseCheckMs).unref();
      },
    );
  }

  const ownSession = (target: CameraTarget, id: string, owner: string | null) => {
    const active = sessions.get(target.group);
    return active?.id === id && active.owner === owner ? active : undefined;
  };

  // The picture and the pad open together. The session may be a moment behind.
  async function openingSession({ group }: CameraTarget, signal: AbortSignal) {
    for (let attempt = 0; !sessions.has(group) && !shared.has(group) && attempt < 10; attempt++)
      await delay(150, undefined, { signal });
  }

  /** Turns the camera to an angle, or only reads where it looks. It travels with the picture, which is open already. */
  async function angle({ req, id, target, abort, json }: CameraCall, owner: string | null) {
    const { target: wanted, ...rest } = (await input(req)) ?? {};
    if (!owner || Object.keys(rest).length || (wanted !== undefined && !validAngle(wanted)))
      throw new DeviceError('invalidRequest', 400);
    await openingSession(target, abort.signal);
    const session = ownSession(target, id, owner);
    const sharedSession = shared.get(target.group);
    if (!session && !sharedSession) throw new DeviceError('cameraBusy', 409);
    const reached = session
      ? await session.command('angle', { target: wanted }, abort.signal)
      : await sharedSession!.angle(target, owner, abort.signal, wanted);
    if (!validAngle(reached)) throw new DeviceError('cameraUnavailable');
    json({ angle: reached.angle, elevation: reached.elevation });
  }

  async function step({ req, id, target, configured, abort, json }: CameraCall, owner: string | null) {
    if (owner) await openingSession(target, abort.signal);
    const session = ownSession(target, id, owner);
    const body = await input(req);
    if (!body || !directions.has(body.direction)) throw new DeviceError('invalidRequest', 400);
    const sharedSession = owner && shared.get(target.group);
    if (owner && !session && !sharedSession) throw new DeviceError('cameraBusy', 409);
    if (!(await motorSteps.turn(target.group, abort.signal))) throw new DeviceError('cameraBusy', 429);
    if (sharedSession) await sharedSession.step(target, owner, abort.signal, body.direction);
    else if (owner)
      await requireArchiveSession(sessions.get(target.group), session, id, owner).command(
        'step',
        { direction: body.direction },
        abort.signal,
      );
    else
      await exclusive(target, abort.signal, async () => {
        await waitCamera(target.did, configured, abort.signal);
        await runTool(target, 'step', { direction: body.direction }, abort.signal);
      });
    json({ sent: true });
  }

  // The rest open the camera, or read what was recorded on it.
  async function serveCamera(
    call: CameraCall,
    action: string,
    archive: Archive,
    cacheOnly: boolean,
    reply: ArchiveReply,
  ) {
    const { url, id, target, configured, revision } = call;
    const review = url.searchParams.get('mode') === 'archive';
    if (!supportsAction(target, action, review)) throw new DeviceError('unsupported', 404);
    const indexKey = recordingIndexKey(target, revision);
    if (cacheOnly) return answerFromCache(call, indexKey);
    const { download, prepare, exportDuration } = archive;
    const cachedExport = url.searchParams.has('cached');
    if (
      cachedExport &&
      (!prepare ||
        url.searchParams.size !== (exportDuration === null ? 2 : 3) ||
        url.searchParams.get('cached') !== '1')
    ) {
      throw new DeviceError('invalidRequest', 400);
    }
    if (!cachedExport && !(download && !prepare)) await prepareTarget(target, configured);
    if (action === 'control') return control(call);
    if (action === 'locate') return lookUp(call);
    const owner = url.searchParams.get('view');
    if (owner !== null && !/^[a-f0-9-]{36}$/.test(owner)) throw new DeviceError('invalidRequest', 400);
    if (action === 'session') return openSession(call, owner, review);
    if (action === 'step') return step(call, owner);
    if (action === 'angle') return angle(call, owner);
    const session = ownSession(target, id, owner);
    await serveArchive({ ...call, ...archive, owner, session, cachedExport, indexKey }, reply);
  }

  async function handle(req: IncomingMessage, res: Reply, url: URL) {
    if (await recordingRoutes.handle(req, res, url)) return true;
    const match = url.pathname.match(matcher);
    if (!match) return false;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const json = (data: unknown, code = 200) => send(res, code, 'application/json', JSON.stringify(data));
    const reply: ArchiveReply = { output: undefined };
    let resolved: CameraTarget | null = null;
    const [, id, action = '', startText] = match;
    try {
      const archive = archiveOptions(req, url, action, startText);
      checkMethod(req, action, archive.prepare, origin);
      const cacheOnly = url.searchParams.has('cacheOnly');
      if (cacheOnly && (action !== 'archive' || startText !== undefined || req.method !== 'GET'))
        throw new DeviceError('invalidRequest', 400);
      const {
        sources: configured,
        issue,
        revision,
      } = await cameraInventory({
        cachedOnly:
          cacheOnly ||
          cachedActions.has(action) ||
          url.searchParams.has('cached') ||
          (archive.download && !archive.prepare),
      });
      if (!id) {
        const devices = [...(await capabilities(configured)).values()];
        json({ devices, inventoryAvailable: !issue });
        return true;
      }
      if (issue === 'unverifiedBuild') throw new DeviceError(issue, 503);
      const name = [...configured.keys()].find(name => cameraId(name) === id)!;
      const target = targetFor(configured.get(name));
      resolved = target;
      const call = { req, res, url, abort, id, name, configured, revision, startText, json };
      const handler = immediate[action];
      if (handler) await handler({ ...call, target });
      else if (target) await serveCamera({ ...call, target }, action, archive, cacheOnly, reply);
      else throw new DeviceError('unsupported', 404);
    } catch (error) {
      const code = error instanceof DeviceError ? error.message : 'cameraUnavailable';
      rememberError(error, abort.signal, resolved, action, id);
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        if (reply.output) reply.output.end(code);
        else res.end();
      } else if (!res.destroyed && !res.writableEnded)
        json({ error: code }, error instanceof DeviceError ? error.status : 502);
    }
    return true;
  }

  return { handle };
}
