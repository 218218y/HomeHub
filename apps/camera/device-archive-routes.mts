// Catalogue, playback and export requests for one camera's SD recordings. The
// caller has authenticated the route and resolved the target; `reply.output` is
// published as soon as a streaming response owns its own error framing.
import { createHmac } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import {
  archiveReport,
  coversClip,
  probeArchiveFile,
  type archiveFiles,
  type ArchiveReport,
} from './archive-files.mts';
import { archiveOutput, archiveRun, planArchiveWindow, writeMedia } from './archive-output.mts';
import type { archiveQueue } from './archive-queue.mts';
import { archiveReadPolicy, archiveWindowSeconds, playbackOptions, requireArchiveSession } from './archive-request.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { cameraInventory, type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';
import type { createRecordingRoutes } from './device-recording-routes.mts';
import { groupKey, viewId, type Send } from './device-request.mts';
import { bindDeviceSession, type ViewingSession } from './device-session.mts';
import { runTool, startTool } from './device-tool.mts';
import type { idleCatalog } from './idle-catalog.mts';
import type { liveRecordings } from './live-recording.mts';
import {
  catalogDay,
  needsLookupCatalog,
  recordedSinceList,
  needsPlaybackCatalog,
  type Clip,
} from './recording-catalog.mts';
import type { createRecordingCatalogService } from './recording-catalog-service.mts';

type Sources = Inventory['sources'];
type RecordingRoutes = ReturnType<typeof createRecordingRoutes>;
type Capture = Awaited<ReturnType<ReturnType<typeof archiveFiles>['begin']>>;
type Receiver = (kind: string, part: Buffer, signal: AbortSignal, openMs?: number) => Promise<unknown> | undefined;
interface ArchiveRoutesOptions {
  sessions: Map<string, ViewingSession>;
  catalogs: ReturnType<typeof createRecordingCatalogService>;
  idleReads: ReturnType<typeof idleCatalog>;
  archives: ReturnType<typeof archiveQueue>;
  files: ReturnType<typeof archiveFiles>;
  recordings: ReturnType<typeof liveRecordings> | null | undefined;
  recordingRoutes: RecordingRoutes;
  backgroundRecovery: ReturnType<typeof backgroundConnectionRecovery>;
  exclusive: <T>(target: CameraTarget, signal: AbortSignal, task: () => Promise<T>) => Promise<T>;
  waitCamera: (did: string, configured: Sources, signal: AbortSignal) => Promise<void>;
  headers: OutgoingHttpHeaders;
  origin: string;
  send: Send;
}
// The native program reads the fields that are not named here.
interface PlayOptions {
  speed: number;
  offset: number;
  following?: Clip[] | undefined;
  coverage?: boolean;
  scanFour?: boolean;
  diagnostics?: boolean;
  [option: string]: unknown;
}
interface ArchiveRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  abort: AbortController;
  id: string;
  name: string;
  target: CameraTarget;
  configured: Sources;
  revision: string | undefined;
  owner: string | null;
  session: ViewingSession | undefined;
  startText: string | undefined;
  download: boolean;
  prepare: boolean;
  exportDuration: string | null;
  cachedExport: boolean;
  scanFour: boolean;
  longNative: boolean;
  indexKey: string;
}
export interface ArchiveReply {
  output: { end: (error?: string) => void } | undefined;
}

export function createArchiveRoutes({
  sessions,
  catalogs,
  idleReads,
  archives,
  files,
  recordings,
  recordingRoutes,
  backgroundRecovery,
  exclusive,
  waitCamera,
  headers,
  origin,
  send,
}: ArchiveRoutesOptions) {
  const currentSession = (target: CameraTarget, expected: ViewingSession | undefined, id: string, owner: string) =>
    requireArchiveSession(sessions.get(target.group), expected, id, owner);

  async function readClip<T = number | undefined>(
    target: CameraTarget,
    configured: Sources,
    id: string,
    owner: string | null,
    expected: ViewingSession | undefined,
    clip: Clip,
    options: PlayOptions,
    signal: AbortSignal,
    receive: Receiver,
    onReport: (report: ArchiveReport | null) => void,
  ): Promise<T> {
    const fields = { start: clip.start, duration: clip.duration, ...options };
    const consume: Receiver = (kind, part, pipeSignal, openMs) => {
      if (kind === 'A') onReport(archiveReport(part, options.coverage || options.scanFour || options.diagnostics));
      else return receive(kind, part, pipeSignal, openMs);
    };
    if (owner) {
      const current = currentSession(target, expected, id, owner);
      if (current.recordingSource) recordings!.end(current.recordingSource.generation);
      // Delayed frames from another scan mode would share the same clock.
      if (
        current.archiveSpeed !== undefined &&
        (current.archiveSpeed !== options.speed || (options.speed > 1 && current.archiveInterrupted))
      )
        throw new DeviceError('sessionExpired', 410);
      current.archiveSpeed = options.speed;
      try {
        return await current.command<T>('play', fields, signal, consume);
      } finally {
        current.archiveInterrupted = signal.aborted;
      }
    }
    return exclusive(target, signal, async () => {
      await waitCamera(target.did, configured, signal);
      signal.throwIfAborted();
      const started = performance.now();
      const session = bindDeviceSession(await startTool(target, 'session', { review: true, single: true }, signal), {
        review: true,
        keepIdle: false,
        signal,
      });
      try {
        await session.ready;
        const openMs = performance.now() - started;
        return await session.command<T>('play', fields, signal, (kind, part, pipeSignal) =>
          consume(kind, part, pipeSignal, openMs),
        );
      } finally {
        await session.stop();
      }
    });
  }

  async function saveCapture(
    capture: Capture,
    clip: Clip,
    format: string,
    offset: string,
    report: ArchiveReport | null | undefined,
    signal: AbortSignal,
  ) {
    if (!capture) return false;
    return capture.commit({ type: format, offset }, async file => {
      signal.throwIfAborted();
      if (report) return coversClip(clip, report) && Number(offset) === report.firstMs;
      if (format !== 'video/mp4') return false;
      const evidence = await probeArchiveFile(file, signal);
      signal.throwIfAborted();
      return (
        evidence &&
        coversClip(clip, {
          ...evidence,
          start: clip.start,
          speed: 1,
          reason: 'finished',
          audioSeen: evidence.audioMs !== null,
        })
      );
    });
  }

  return async function serveArchive(request: ArchiveRequest, reply: ArchiveReply) {
    const {
      req,
      res,
      url,
      abort,
      id,
      name,
      target,
      configured,
      revision,
      owner,
      session,
      startText,
      download,
      prepare,
      exportDuration,
      cachedExport,
      scanFour,
      longNative,
      indexKey,
    } = request;
    const json = (data: unknown) => send(res, 200, 'application/json', JSON.stringify(data));
    const catalogState = () => ({
      ...catalogs.state(indexKey),
      catalogScope: createHmac('sha256', groupKey).update(indexKey).digest('hex'),
    });
    let index = catalogs.get(indexKey);
    async function refreshIndex(start?: number, refresh = false) {
      await idleReads.preempt(target.group);
      abort.signal.throwIfAborted();
      const foreground = start !== undefined || url.searchParams.has('at');
      const result = await catalogs.refresh(indexKey, abort.signal, {
        foreground,
        cancelWhenUnobserved: !owner,
        read: (signal, onPromote) =>
          archives.run(
            target.group,
            signal,
            async () => {
              if (owner) currentSession(target, session, id, owner);
              if (session?.recordingSource && recordings!.busy(session.recordingSource.generation)) {
                throw new DeviceError('cameraInUse', 409);
              }
              const latest = catalogs.get(indexKey);
              if (
                latest &&
                (start !== undefined
                  ? !needsPlaybackCatalog(latest, start, catalogs.needsRefresh)
                  : (!refresh || latest !== index) && !catalogs.needsRefresh(latest))
              ) {
                return { value: latest, partial: latest.partial, observed: false };
              }
              const entries: { partial: boolean } = owner
                ? await session!.command('catalog', {}, signal)
                : JSON.parse(
                    (
                      await exclusive(target, signal, async () => {
                        await waitCamera(target.did, configured, signal);
                        const result = await runTool(target, 'catalog', {}, signal);
                        signal.throwIfAborted();
                        backgroundRecovery.authenticated(target);
                        return result;
                      })
                    ).toString(),
                  );
              signal.throwIfAborted();
              if ((await cameraInventory({ cachedOnly: true })).revision !== revision) {
                throw new DeviceError('sessionExpired', 410);
              }
              signal.throwIfAborted();
              if (owner) currentSession(target, session, id, owner);
              const value = catalogs.publish(indexKey, entries, signal);
              return { value, partial: entries.partial };
            },
            { catalogue: !foreground, onPromote },
          ),
        fallback(error) {
          if (((error as { status?: number } | undefined)?.status ?? Infinity) < 500) throw error;
          const previous = error ? catalogs.stale(indexKey) : catalogs.get(indexKey);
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
        if (continuous && needsPlaybackCatalog(index, start, catalogs.needsRefresh)) {
          index = await refreshIndex(start);
        }
      }
      const clip = index?.starts.get(start);
      if (!index || !clip || (exportDuration !== null && clip.duration !== Number(exportDuration))) {
        throw new DeviceError('clipMissing', 404);
      }
      catalogs.touch(indexKey, index);
      const listing = index;
      const key = indexKey + ':' + start + ':' + clip.duration;
      const cached = files.get(key);
      if (cachedExport && !cached) throw new DeviceError('exportNeedsReader', 409);
      if (prepare) {
        const notify = (value: object) => {
          if (!res.destroyed) res.write(JSON.stringify(value) + '\n');
        };
        const output = {
          end: (error?: string) => {
            notify(error ? { error } : { ready: true });
            res.end();
          },
        };
        reply.output = output;
        res.writeHead(200, { ...headers, 'Content-Type': 'application/x-ndjson' });
        if (!cached) notify({ phase: 'waiting' });
        if (!cached)
          await archives.run(target.group, abort.signal, async () => {
            if (owner) currentSession(target, session, id, owner);
            if (files.get(key)) return;
            const capture = await files.begin(key);
            if (!capture) throw new DeviceError('archiveCapacity', 503);
            let format: string | undefined, report: ArchiveReport | null | undefined;
            let offset = '0',
              bytes = 0,
              last = -Infinity;
            try {
              await readClip(
                target,
                configured,
                id,
                owner,
                session,
                clip,
                { speed: 1, offset: 0 },
                abort.signal,
                (kind, part, pipeSignal) => {
                  abort.signal.throwIfAborted();
                  if (kind === 'F') {
                    [format = '', offset = '0'] = part.toString('ascii').split('\t');
                    if (!videoType.test(format) || !/^\d{1,6}$/.test(offset)) throw new DeviceError('clipIncomplete');
                  } else if (kind === 'M' && format) {
                    bytes += part.length;
                    if (performance.now() - last >= 350) {
                      if (res.writableLength > 32768) throw new DeviceError('timedOut', 504);
                      notify({ phase: 'reading', bytes });
                      last = performance.now();
                    }
                    return capture.append(part, pipeSignal);
                  }
                },
                value => {
                  report = value;
                },
              );
              abort.signal.throwIfAborted();
              notify({ phase: 'verifying' });
              if (!(await saveCapture(capture, clip, format!, offset, report, abort.signal))) {
                throw new DeviceError('archiveUnverified', 422);
              }
            } finally {
              await capture.discard();
            }
          });
        if (!abort.signal.aborted) output.end();
        return;
      }
      if (download) {
        if (!cached) throw new DeviceError('clipMissing', 404);
        await writeMedia(res, req, files, cached, start, name, headers, true, abort.signal);
        return;
      }
      if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
      const { continuous, framed, receipt, speed, offset } = playbackOptions(url.searchParams, clip.duration);
      if (
        scanFour &&
        (!owner ||
          !continuous ||
          !framed ||
          receipt ||
          speed !== 4 ||
          offset ||
          target.model !== 'isa.camera.hlc7' ||
          target.lens !== '0')
      )
        throw new DeviceError('unsupported', 403);
      if (
        longNative &&
        (!owner ||
          !continuous ||
          !framed ||
          speed !== 1 ||
          offset ||
          clip.duration > 660 ||
          target.model !== 'isa.camera.hlc7' ||
          target.lens !== '0' ||
          process.env.CAMERA_ARCHIVE_SOURCE_CLOCK !== '1' ||
          process.env.CAMERA_ARCHIVE_HLC7_NATIVE_WINDOW !== '1' ||
          process.env.CAMERA_ARCHIVE_HLC7_OPEN_END === '1' ||
          process.env.CAMERA_ARCHIVE_HLC7_STAY === '1')
      ) {
        throw new DeviceError('unsupported', 403);
      }
      if (req.headers['x-camera-archive-rate-probe'] === '1') {
        if (
          process.env.CAMERA_ARCHIVE_HLC7_RATE_PROBE !== '1' ||
          target.model !== 'isa.camera.hlc7' ||
          owner ||
          speed !== 1 ||
          offset !== 0 ||
          !framed ||
          clip.duration < 30
        ) {
          throw new DeviceError('unsupported', 400);
        }
        const result = await archives.run(target.group, abort.signal, () =>
          readClip<{ samples?: unknown[] } | undefined>(
            target,
            configured,
            id,
            null,
            undefined,
            clip,
            { speed: 1, offset: 0, rateProbe: true },
            abort.signal,
            () => undefined,
            () => {},
          ),
        );
        if (!result || !Array.isArray(result.samples) || result.samples.length > 4)
          throw new DeviceError('clipIncomplete');
        json(result);
        return;
      }
      if (!continuous && !offset && speed === 1 && cached) {
        await writeMedia(res, req, files, cached, start, name, headers, false, abort.signal);
        return;
      }
      const { clientRate, readSpeed } = archiveReadPolicy(target.model, speed, scanFour);
      const companion = Boolean(
        req.headers['x-camera-archive-companion'] === '1' && owner && framed && continuous && speed === 1,
      );
      const captureTab = req.headers['x-camera-capture-tab'];
      const recordArchive =
        recordingRoutes.archiveRecordingAllowed(target, id) &&
        typeof captureTab === 'string' &&
        viewId.test(captureTab) &&
        owner &&
        framed &&
        speed === 1 &&
        !companion &&
        !scanFour &&
        !longNative &&
        (!req.headers.origin || req.headers.origin === origin);
      const trace: { started: number; queuedMs?: number } | undefined =
        (companion || process.env.CAMERA_ARCHIVE_DIAGNOSTICS === '1') && req.headers['x-camera-archive-trace'] === '1'
          ? { started: performance.now() }
          : undefined;
      const output = archiveOutput(res, headers, framed, receipt);
      reply.output = output;
      await archives.run(target.group, abort.signal, async () => {
        if (trace) trace.queuedMs = Math.round(performance.now() - trace.started);
        if (owner) currentSession(target, session, id, owner);
        const capture = speed === 1 && !continuous && !offset && !files.get(key) ? await files.begin(key) : null;
        const run = continuous
          ? archiveRun(listing, clip, longNative ? 660 : scanFour ? 300 : archiveWindowSeconds(readSpeed))
          : null;
        const scanBoundary =
          scanFour && run && !listing.stale ? listing.ordered.find(entry => entry.start === run.end) : undefined;
        let report: ArchiveReport | null | undefined;
        let received = false;
        let recording: ReturnType<RecordingRoutes['attachArchiveCapture']> | undefined;
        try {
          const rolling = process.env.CAMERA_ARCHIVE_ROLLING === '1';
          const planWindow =
            rolling || trace
              ? (declaredEnd: number | null, endType: 'absent' | 'valid' | 'invalid') =>
                  planArchiveWindow(listing, run, {
                    rolling: rolling || companion,
                    speed: readSpeed,
                    declaredEnd,
                    endType,
                  })
              : undefined;
          const sourceClock =
            speed === 1 &&
            continuous &&
            target.model === 'isa.camera.hlc7' &&
            process.env.CAMERA_ARCHIVE_SOURCE_CLOCK === '1';
          const openEnded = process.env.CAMERA_ARCHIVE_HLC7_OPEN_END === '1';
          const stayInArchive = process.env.CAMERA_ARCHIVE_HLC7_STAY === '1';
          const nativeWindow =
            sourceClock &&
            framed &&
            !offset &&
            !openEnded &&
            !stayInArchive &&
            process.env.CAMERA_ARCHIVE_HLC7_NATIVE_WINDOW === '1';
          const normalizeMedia = nativeWindow && process.env.CAMERA_ARCHIVE_HLC7_MEDIA_VALIDATION === '1';
          const continuation = await readClip(
            target,
            configured,
            id,
            owner,
            session,
            clip,
            {
              offset,
              speed: readSpeed,
              following: run?.following,
              ...(trace && { diagnostics: true }),
              ...(scanFour && { scanFour: true, scanBoundary }),
              ...(sourceClock && {
                sourceClock,
                hlc7OpenEnded: openEnded,
                hlc7StayInArchive: stayInArchive,
                nativeWindow,
                normalizeMedia,
                coverage: Boolean(companion),
                epochs: Boolean(companion && normalizeMedia && process.env.CAMERA_ARCHIVE_HLC7_EPOCHS === '1'),
                ...(longNative && { longNative: true }),
              }),
            },
            abort.signal,
            (kind, part, pipeSignal, openMs) => {
              if (kind === 'F') {
                const format = part.toString('ascii');
                const mime = format.split('\t', 1)[0]!;
                if (
                  recordArchive &&
                  videoType.test(mime) &&
                  mime !== 'video/mp4' &&
                  recordingRoutes.captureAvailable()
                ) {
                  recording = recordingRoutes.attachArchiveCapture(res, id, owner!, captureTab as string, revision);
                  recording.source.receive('F', Buffer.from(mime, 'ascii'));
                }
                output.format(format, {
                  run,
                  openMs,
                  planWindow,
                  trace,
                  clientRate: continuous && clientRate,
                  recordingGeneration: recording?.source.generation,
                });
                return;
              }
              if (kind !== 'M') return;
              if (res.writableLength > mediaQueueLimit || res.destroyed) throw new DeviceError('cameraUnavailable');
              received ||= part.length > 0;
              void capture?.append(part);
              if (recording) {
                recording.source.receive('M', part);
                recording.touch();
              }
              return output.media(part, pipeSignal);
            },
            value => {
              report = value;
            },
          );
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
      return;
    }

    const refresh = url.searchParams.get('refresh') === '1';
    const instant = url.searchParams.get('at');
    if (instant !== null && (!/^\d{1,10}$/.test(instant) || +instant <= 0 || +instant > 0xffffffff)) {
      throw new DeviceError('invalidRequest', 400);
    }
    if (owner) currentSession(target, session, id, owner);
    if (
      !index ||
      refresh ||
      (instant === null
        ? catalogs.needsRefresh(index)
        : needsLookupCatalog(index, Number(instant), catalogs.needsRefresh))
    )
      index = await refreshIndex(undefined, refresh || (instant !== null && recordedSinceList(index, Number(instant))));
    if (abort.signal.aborted) return;
    catalogs.touch(indexKey, index);
    // A list that only aged, without a failed read, is still the complete list
    // of its checkedAt time and needs no warning after a jump.
    const aged =
      instant !== null &&
      index.stale &&
      !index.partial &&
      index.attemptedAt === index.verifiedAt &&
      Date.now() - index.verifiedAt < 600000;
    json({
      ...catalogDay(index, url.searchParams.get('date'), instant === null ? undefined : Number(instant)),
      ...(aged && { catalogStatus: 'complete' }),
      ...catalogState(),
    });
  };
}
