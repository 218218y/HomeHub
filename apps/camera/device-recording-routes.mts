// Owns the media sources a browser may record from: live views, engine views and
// archive playback. A source exists from attach until its close, and every
// archive capture is closed by interruption, inactivity or service shutdown.
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { archiveRecordingSource } from './archive-recording.mts';
import { cameraInventory, type CameraTarget } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { input, targetFor, viewId, type Reply, type Send } from './device-request.mts';
import { liveRecordingSource, type liveRecordings } from './live-recording.mts';

// Each one keeps up to 24 MiB of what its camera sent, so that recording begins at the picture on the screen.
const archiveCaptureLimit = 16;
// A page that closes says so. This is for one that vanished, and is longer than any window lasts.
const archiveCaptureIdleMs = 10 * 60 * 1000;

type AllowedIds = Set<string> | undefined;
interface RecordingRoutesOptions {
  recordings: ReturnType<typeof liveRecordings> | null | undefined;
  archives: { has: (group: string) => boolean };
  allowlists: { recordingIds: AllowedIds; engineRecordingIds: Set<string>; archiveRecordingIds: AllowedIds };
  cameraId: (name: string) => string;
  send: Send;
  headers: OutgoingHttpHeaders;
  origin: string;
}
// One picture that a page is showing now, and may record from.
interface RecordableView {
  id: string;
  view: string;
  tab: string;
  revision: string | undefined;
  source: Pick<ReturnType<typeof liveRecordingSource>, 'generation' | 'init'>;
  signal?: AbortSignal;
  interrupted?: boolean;
}
interface ArchiveCapture extends RecordableView {
  source: ReturnType<typeof archiveRecordingSource>;
  activeId: string | undefined;
  close: (reason: string) => void;
  touch: () => void;
  interrupt: () => void;
}

export function createRecordingRoutes({
  recordings,
  archives,
  allowlists,
  cameraId,
  send,
  headers,
  origin,
}: RecordingRoutesOptions) {
  const { recordingIds, engineRecordingIds, archiveRecordingIds } = allowlists;
  const recordable = new Map<string, RecordableView>();
  const archiveCaptures = new Map<string, ArchiveCapture>();

  function liveRecordingAllowed(target: CameraTarget, id: string) {
    return Boolean(recordings && target.direct && !target.missing && (recordingIds?.has(id) ?? true));
  }

  function archiveRecordingAllowed(target: CameraTarget, id: string) {
    return Boolean(
      recordings && target.direct && target.recordings && !target.missing && (archiveRecordingIds?.has(id) ?? true),
    );
  }

  function engineRecordingAllowed(id: string) {
    return Boolean(recordings && engineRecordingIds.has(id));
  }

  async function handleRecording(req: IncomingMessage, res: Reply, url: URL) {
    const route =
      /^\/api\/live-recordings\/(?:download\/([a-f0-9-]{36})|([a-f0-9]{24})\/(start|follow|stop|status|ticket|release))$/.exec(
        url.pathname,
      );
    if (!route) return false;
    const [, ticket, camera, action] = route;
    try {
      if (!recordings) throw new DeviceError('unsupported', 404);
      if (url.search || (req.headers.origin && req.headers.origin !== origin))
        throw new DeviceError('invalidRequest', 400);
      if (ticket) {
        if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
        const { file, filename } = await recordings.download(ticket);
        try {
          const { size } = await file.stat();
          res.writeHead(200, {
            ...headers,
            'Content-Type': 'video/mp4',
            'Content-Length': size,
            'Content-Disposition': 'attachment; filename="' + filename + '"',
          });
          await pipeline(file.createReadStream({ autoClose: false }), res);
        } finally {
          await file.close();
        }
        return true;
      }
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-camera-action'] !== 'live-recording')
        throw new DeviceError('invalidRequest', 403);
      const { id, tab, view, generation, previous, audio, mediaMs } = (await input(req)) ?? {};
      if (
        ![id, tab, view, generation].every(value => typeof value === 'string' && viewId.test(value)) ||
        (action === 'start' && typeof audio !== 'boolean') ||
        (action === 'follow' && (typeof previous !== 'string' || !viewId.test(previous) || mediaMs === undefined)) ||
        (mediaMs !== undefined && (!Number.isSafeInteger(mediaMs) || mediaMs < 0 || mediaMs > 1020000))
      ) {
        throw new DeviceError('invalidRequest', 400);
      }
      const owner = { camera: camera!, tab, view, generation };
      const archive = archiveCaptures.get(generation);
      const own = (capture: ArchiveCapture | undefined) =>
        capture && capture.id === camera && capture.view === view && capture.tab === tab ? capture : null;
      const ownArchive = own(archive);
      let value;
      if (action === 'release') {
        ownArchive?.close('recordingArchiveInterrupted');
        value = {};
      } else if (action === 'start') {
        const { sources, revision } = await cameraInventory({ cachedOnly: true });
        const name = [...sources.keys()].find(name => cameraId(name) === camera);
        const target = targetFor(sources.get(name!));
        const live: RecordableView | undefined = archive ?? recordable.get(generation);
        if (
          !target ||
          !live?.source.init ||
          live.signal?.aborted ||
          live.interrupted ||
          live.id !== camera ||
          live.view !== view ||
          live.tab !== tab ||
          live.revision !== revision ||
          res.destroyed
        ) {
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
      } else if (action === 'follow') {
        const before = own(archiveCaptures.get(previous));
        if (!ownArchive?.source.init || ownArchive.interrupted || ownArchive.activeId || before?.activeId !== id)
          throw new DeviceError('recordingSourceChanged', 409);
        const { source } = ownArchive;
        source.canStart(-1);
        before!.source.finish();
        value = recordings.follow(id, { ...owner, generation: previous }, generation, source.init!);
        ownArchive.activeId = id;
        source.start(mediaMs, -1);
        before!.close('recordingArchiveInterrupted');
      } else if (action === 'ticket') value = { ticket: recordings.ticket(id, owner) };
      else {
        value = recordings.status(id, owner);
        if (ownArchive && ownArchive.activeId === id && mediaMs !== undefined) {
          ownArchive.touch();
          ownArchive.source.progress(mediaMs);
        }
        if (action === 'stop') {
          value = recordings.stop(id, owner);
          if (ownArchive && ownArchive.activeId === id) ownArchive.source.stopped();
        } else value = recordings.status(id, owner);
      }
      send(res, 200, 'application/json', JSON.stringify(value));
    } catch (error) {
      if (!res.headersSent && !res.destroyed)
        send(
          res,
          error instanceof DeviceError ? error.status : 503,
          'application/json',
          JSON.stringify({ error: error instanceof DeviceError ? error.message : 'recordingUnavailable' }),
        );
    }
    return true;
  }

  function attachRecordingSource(
    id: string,
    view: string,
    tab: string,
    signal: AbortSignal,
    revision: string | undefined,
  ) {
    const source = liveRecordingSource();
    const { generation } = source;
    recordable.set(generation, { source, id, view, tab, signal, revision });
    function close() {
      recordable.delete(generation);
      recordings!.end(generation, 'sourceClosed');
    }
    return {
      source,
      close,
      receive(kind: string, bytes: Buffer) {
        const received = source.receive(kind, bytes);
        if (received === 'init') return { generation, audio: Boolean(source.init!.audio) };
        if (received === 'fragment') recordings!.receive(generation, bytes);
        else if (received === 'invalid' || received === 'reconfigure')
          recordings!.end(generation, 'recordingMediaInvalid');
      },
    };
  }

  function attachArchiveCapture(res: Reply, id: string, view: string, tab: string, revision: string | undefined) {
    const source = archiveRecordingSource(
      bytes => recordings!.receive(source.generation, bytes),
      reason => recordings!.end(source.generation, reason),
    );
    let touched = performance.now();
    const timer = setInterval(() => {
      if (performance.now() - touched >= archiveCaptureIdleMs) close('recordingArchiveInterrupted');
    }, 5000).unref();
    let interrupted: NodeJS.Timeout | undefined;
    function close(reason: string) {
      clearInterval(timer);
      clearTimeout(interrupted);
      archiveCaptures.delete(source.generation);
      recordings!.end(source.generation, reason);
    }
    const capture: ArchiveCapture = {
      id,
      view,
      tab,
      revision,
      source,
      close,
      activeId: undefined,
      get interrupted() {
        return Boolean(interrupted);
      },
      touch() {
        touched = performance.now();
      },
      interrupt() {
        interrupted ??= setTimeout(() => close('recordingArchiveInterrupted'), 2500).unref();
      },
    };
    // A page reads one window at a time. Only a recording may still need the window before it.
    for (const other of archiveCaptures.values())
      if (other.id === id && other.view === view && other.tab === tab && !other.activeId)
        other.close('recordingArchiveInterrupted');
    archiveCaptures.set(source.generation, capture);
    res.once('close', () => {
      if (!res.writableFinished) capture.interrupt();
    });
    return capture;
  }

  async function recordEngineStream(id: string, view: string, tab: string, signal: AbortSignal) {
    if (!engineRecordingAllowed(id)) return;
    const { sources, revision } = await cameraInventory({ cachedOnly: true });
    if (signal.aborted || !revision || ![...sources.keys()].some(name => cameraId(name) === id)) return;
    return attachRecordingSource(id, view, tab, signal, revision);
  }

  const captureAvailable = () => archiveCaptures.size < archiveCaptureLimit;

  // Changing the stream's codec description would corrupt an open MP4 recording.
  function recordingView(id: string, view: string, tab: string) {
    return [...recordable.values()].some(
      entry => entry.id === id && entry.view === view && entry.tab === tab && recordings?.busy(entry.source.generation),
    );
  }

  function closeCaptures(reason: string) {
    for (const capture of archiveCaptures.values()) capture.close(reason);
  }

  return {
    handle: handleRecording,
    liveRecordingAllowed,
    archiveRecordingAllowed,
    engineRecordingAllowed,
    attachRecordingSource,
    attachArchiveCapture,
    recordEngineStream,
    captureAvailable,
    recordingView,
    closeCaptures,
  };
}
