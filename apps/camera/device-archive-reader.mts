// Reads one recording from the camera, through the viewer's open session or a short one of its own, and keeps what was
// read when it proves complete.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import {
  archiveReport,
  coversClip,
  probeArchiveFile,
  type archiveFiles,
  type ArchiveReport,
} from './archive-files.mts';
import type { archiveQueue } from './archive-queue.mts';
import { requireArchiveSession } from './archive-request.mts';
import type { backgroundConnectionRecovery } from './connection-recovery.mts';
import { type CameraTarget, type Inventory } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import type { createRecordingRoutes } from './device-recording-routes.mts';
import { type Send } from './device-request.mts';
import { bindDeviceSession, type ViewingSession } from './device-session.mts';
import { startTool } from './device-tool.mts';
import type { idleCatalog } from './idle-catalog.mts';
import type { liveRecordings } from './live-recording.mts';
import { type Clip } from './recording-catalog.mts';
import type { createRecordingCatalogService } from './recording-catalog-service.mts';

export type Sources = Inventory['sources'];
export type RecordingRoutes = ReturnType<typeof createRecordingRoutes>;
type Capture = Awaited<ReturnType<ReturnType<typeof archiveFiles>['begin']>>;
export type Receiver = (
  kind: string,
  part: Buffer,
  signal: AbortSignal,
  openMs?: number,
) => Promise<unknown> | undefined;
export interface ArchiveRoutesOptions {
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
export interface PlayOptions {
  speed: number;
  offset: number;
  following?: Clip[] | undefined;
  coverage?: boolean;
  scanFour?: boolean;
  diagnostics?: boolean;
  [option: string]: unknown;
}
export interface ArchiveRequest {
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

export function createArchiveReader({
  sessions,
  recordings,
  exclusive,
  waitCamera,
}: Pick<ArchiveRoutesOptions, 'sessions' | 'recordings' | 'exclusive' | 'waitCamera'>) {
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

  return { currentSession, readClip, saveCapture };
}
export type ArchiveReader = ReturnType<typeof createArchiveReader>;

/** The clip that was asked for, and the list it was found in. */
export interface ChosenClip {
  clip: Clip;
  start: number;
  listing: NonNullable<ReturnType<ArchiveRoutesOptions['catalogs']['get']>>;
  key: string;
  cached: ReturnType<ArchiveRoutesOptions['files']['get']>;
}
