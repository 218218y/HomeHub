// Playing a recording to the page while the camera sends it.
import { type ArchiveReport } from './archive-files.mts';
import { archiveOutput, archiveRun, planArchiveWindow, writeMedia } from './archive-output.mts';
import { archiveReadPolicy, archiveWindowSeconds, playbackOptions } from './archive-request.mts';
import { DeviceError, mediaQueueLimit, videoType } from './device-protocol.mts';
import { viewId } from './device-request.mts';
import { type Clip } from './recording-catalog.mts';
import type {
  ArchiveReader,
  ArchiveReply,
  ArchiveRequest,
  ArchiveRoutesOptions,
  ChosenClip,
  PlayOptions,
  RecordingRoutes,
} from './device-archive-reader.mts';

export function createArchivePlayback(
  { archives, files, recordingRoutes, headers, origin }: ArchiveRoutesOptions,
  reader: ArchiveReader,
) {
  const { currentSession, readClip, saveCapture } = reader;

  // The longer and faster windows are for one camera model, and only for a viewer with a session.
  function refuseUnsupported(
    { owner, target, scanFour, longNative }: ArchiveRequest,
    clip: Clip,
    { continuous, framed, receipt, speed, offset }: ReturnType<typeof playbackOptions>,
  ) {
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
  }

  async function probeRate(
    request: ArchiveRequest,
    clip: Clip,
    { framed, speed, offset }: ReturnType<typeof playbackOptions>,
  ) {
    const { abort, id, target, configured, owner } = request;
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
    if (!result || !Array.isArray(result.samples) || result.samples.length > 4) throw new DeviceError('clipIncomplete');
    return result;
  }

  // A picture that is watched can also be recorded, when the page of this house asks for it.
  function recordingTab({ req, id, target, owner, scanFour, longNative }: ArchiveRequest, watched: boolean) {
    const captureTab = req.headers['x-camera-capture-tab'];
    return recordingRoutes.archiveRecordingAllowed(target, id) &&
      typeof captureTab === 'string' &&
      viewId.test(captureTab) &&
      owner &&
      watched &&
      !scanFour &&
      !longNative &&
      (!req.headers.origin || req.headers.origin === origin)
      ? captureTab
      : undefined;
  }

  return async function playClip(
    request: ArchiveRequest,
    reply: ArchiveReply,
    { clip, start, listing, key, cached }: ChosenClip,
  ) {
    const { req, res, url, abort, id, name, target, configured, revision, owner, session, scanFour, longNative } =
      request;
    const options = playbackOptions(url.searchParams, clip.duration);
    const { continuous, framed, receipt, speed, offset } = options;
    refuseUnsupported(request, clip, options);
    if (req.headers['x-camera-archive-rate-probe'] === '1') return probeRate(request, clip, options);
    if (!continuous && !offset && speed === 1 && cached) {
      await writeMedia(res, req, files, cached, start, name, headers, false, abort.signal);
      return;
    }
    const { clientRate, readSpeed } = archiveReadPolicy(target.model, speed, scanFour);
    const companion = Boolean(
      req.headers['x-camera-archive-companion'] === '1' && owner && framed && continuous && speed === 1,
    );
    const captureTab = recordingTab(request, framed && speed === 1 && !companion);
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
        const continuation = await readClip(
          target,
          configured,
          id,
          owner,
          session,
          clip,
          readOptions(request, run?.following, scanBoundary, {
            offset,
            speed,
            readSpeed,
            continuous,
            framed,
            companion,
            diagnostics: Boolean(trace),
          }),
          abort.signal,
          (kind, part, pipeSignal, openMs) => {
            if (kind === 'F') {
              const format = part.toString('ascii');
              const mime = format.split('\t', 1)[0]!;
              if (captureTab && videoType.test(mime) && mime !== 'video/mp4' && recordingRoutes.captureAvailable()) {
                recording = recordingRoutes.attachArchiveCapture(res, id, owner!, captureTab, revision);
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
  };
}

interface ReadChoice {
  offset: number;
  speed: number;
  readSpeed: number;
  continuous: boolean;
  framed: boolean;
  companion: boolean;
  diagnostics: boolean;
}
/** What the native program is asked for. The clock and window options are for one camera model. */
function readOptions(
  { target, scanFour, longNative }: ArchiveRequest,
  following: Clip[] | undefined,
  scanBoundary: Clip | undefined,
  { offset, speed, readSpeed, continuous, framed, companion, diagnostics }: ReadChoice,
): PlayOptions {
  const sourceClock =
    speed === 1 && continuous && target.model === 'isa.camera.hlc7' && process.env.CAMERA_ARCHIVE_SOURCE_CLOCK === '1';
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
  return {
    offset,
    speed: readSpeed,
    following,
    ...(diagnostics && { diagnostics: true }),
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
  };
}
