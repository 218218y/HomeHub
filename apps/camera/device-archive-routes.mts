// Catalogue, playback and export requests for one camera's SD recordings. The
// caller has authenticated the route and resolved the target; `reply.output` is
// published as soon as a streaming response owns its own error framing.
import { createHmac } from 'node:crypto';
import { type ArchiveReport } from './archive-files.mts';
import { writeMedia } from './archive-output.mts';
import { playbackOptions } from './archive-request.mts';
import { cameraInventory } from './device-inventory.mts';
import { DeviceError, videoType } from './device-protocol.mts';
import { groupKey } from './device-request.mts';
import { runTool } from './device-tool.mts';
import { catalogDay, needsLookupCatalog, recordedSinceList, needsPlaybackCatalog } from './recording-catalog.mts';
import { createArchivePlayback } from './device-archive-playback.mts';
import {
  createArchiveReader,
  type ArchiveReply,
  type ArchiveRequest,
  type ArchiveRoutesOptions,
  type ChosenClip,
} from './device-archive-reader.mts';
export type { ArchiveReply } from './device-archive-reader.mts';

export function createArchiveRoutes(options: ArchiveRoutesOptions) {
  const { catalogs, idleReads, archives, files, recordings, backgroundRecovery, exclusive, waitCamera, headers, send } =
    options;
  const reader = createArchiveReader(options);
  const { currentSession, readClip, saveCapture } = reader;
  const playClip = createArchivePlayback(options, reader);

  type Index = NonNullable<ReturnType<typeof catalogs.get>>;
  async function refreshIndex(
    request: ArchiveRequest,
    index: Index | undefined,
    start?: number,
    refresh = false,
  ): Promise<Index> {
    const { url, abort, id, target, configured, revision, owner, session, indexKey } = request;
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

  /** Reads a whole clip to the server's disk, tells the page how far it is, and verifies it before offering it. */
  async function prepareExport(request: ArchiveRequest, reply: ArchiveReply, { clip, key, cached }: ChosenClip) {
    const { res, abort, id, target, configured, owner, session } = request;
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
  }

  /** The clip that starts at the asked second. The list is read again when it may miss it. */
  async function chooseClip(request: ArchiveRequest, startText: string): Promise<ChosenClip> {
    const { req, url, download, exportDuration, cachedExport, indexKey } = request;
    let index = catalogs.get(indexKey);
    const start = Number(startText);
    if (req.method === 'GET' && !download && url.searchParams.has('continuous')) {
      // Reject invalid flags, offsets and speeds before querying the card.
      const { continuous } = playbackOptions(url.searchParams, 900);
      if (continuous && needsPlaybackCatalog(index, start, catalogs.needsRefresh)) {
        index = await refreshIndex(request, index, start);
      }
    }
    const clip = index?.starts.get(start);
    if (!index || !clip || (exportDuration !== null && clip.duration !== Number(exportDuration))) {
      throw new DeviceError('clipMissing', 404);
    }
    catalogs.touch(indexKey, index);
    const key = indexKey + ':' + start + ':' + clip.duration;
    const cached = files.get(key);
    if (cachedExport && !cached) throw new DeviceError('exportNeedsReader', 409);
    return { clip, start, listing: index, key, cached };
  }

  /** The recordings of one day, or the recording at one moment. */
  async function listRecordings(request: ArchiveRequest) {
    const { url, abort, id, target, owner, session, indexKey } = request;
    let index = catalogs.get(indexKey);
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
      index = await refreshIndex(
        request,
        index,
        undefined,
        refresh || (instant !== null && recordedSinceList(index, Number(instant))),
      );
    if (abort.signal.aborted) return undefined;
    catalogs.touch(indexKey, index);
    // A list that only aged, without a failed read, is still the complete list
    // of its checkedAt time and needs no warning after a jump.
    const aged =
      instant !== null &&
      index.stale &&
      !index.partial &&
      index.attemptedAt === index.verifiedAt &&
      Date.now() - index.verifiedAt < 600000;
    return {
      ...catalogDay(index, url.searchParams.get('date'), instant === null ? undefined : Number(instant)),
      ...(aged && { catalogStatus: 'complete' }),
      ...catalogs.state(indexKey),
      catalogScope: createHmac('sha256', groupKey).update(indexKey).digest('hex'),
    };
  }

  return async function serveArchive(request: ArchiveRequest, reply: ArchiveReply) {
    const { req, res, abort, id, name, target, owner, session, startText, download, prepare } = request;
    const json = (data: unknown) => send(res, 200, 'application/json', JSON.stringify(data));
    if (startText === undefined) {
      const listed = await listRecordings(request);
      if (listed) json(listed);
      return;
    }
    if (owner) currentSession(target, session, id, owner);
    const chosen = await chooseClip(request, startText);
    if (prepare) {
      await prepareExport(request, reply, chosen);
      return;
    }
    if (download) {
      if (!chosen.cached) throw new DeviceError('clipMissing', 404);
      await writeMedia(res, req, files, chosen.cached, chosen.start, name, headers, true, abort.signal);
      return;
    }
    if (req.method !== 'GET') throw new DeviceError('invalidRequest', 405);
    const probed = await playClip(request, reply, chosen);
    if (probed) json(probed);
  };
}
