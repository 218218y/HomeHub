import { randomUUID } from 'node:crypto';
import { link, mkdir, open, statfs, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { DeviceError, videoType } from './device-protocol.mts';
import { recordingFragment, recordingInit } from './live-recording-mp4.mts';

type Init = ReturnType<typeof recordingInit>;
type Fragment = ReturnType<typeof recordingFragment>;
type State = 'arming' | 'recording' | 'finalizing' | 'ready' | 'partial' | 'failed';
type Owner = { camera: string; tab: string; view: string; generation: string };

export function liveRecordingSource() {
  let init: Init | undefined;
  let formatted = false;
  let invalid = false;
  return {
    generation: randomUUID(),
    get init() {
      return invalid ? undefined : init;
    },
    receive(kind: string, bytes: Buffer) {
      if (invalid) return;
      if (kind === 'F') {
        if (formatted || !videoType.test(bytes.toString('ascii'))) {
          invalid = true;
          return 'invalid';
        }
        formatted = true;
      } else if (kind === 'Q') {
        if (!formatted || !init || !videoType.test(bytes.toString('ascii'))) {
          invalid = true;
          return 'invalid';
        }
        init = undefined;
        return 'reconfigure';
      } else if (kind === 'M' && !init) {
        try {
          if (!formatted) throw new Error('missing format');
          init = recordingInit(bytes);
          return 'init';
        } catch {
          invalid = true;
          return 'invalid';
        }
      }
      return init && kind === 'M' ? 'fragment' : undefined;
    },
  };
}

const mib = 1024 * 1024;
const reserve = 512n * BigInt(mib);
const audioDrainMs = 750;
const audioTailTargetMs = 80n;
const audioTailLimitMs = 200n;
const simultaneous = 16;
const terminal = (state: State) => state === 'ready' || state === 'partial' || state === 'failed';

async function write(handle: FileHandle, parts: Buffer[]) {
  for (const part of parts) {
    let offset = 0;
    while (offset < part.length) {
      const { bytesWritten } = await handle.write(part, offset, part.length - offset);
      if (!bytesWritten) throw new Error('short write');
      offset += bytesWritten;
    }
  }
}

function recordingFile(
  directory: string,
  id: string,
  owner: Owner,
  init: Init,
  includeAudio: boolean,
  limits: { maxBytes: number; queueBytes: number; stallMs: number },
  released: () => void,
) {
  const name = `HomeHub-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
  const partialName = name + '.partial.mp4';
  const finalName = name + '.mp4';
  const partialPath = join(directory, partialName);
  const readyPath = join(directory, finalName);
  const audio = includeAudio ? init.audio : undefined;
  const queue: { parts: Buffer[]; bytes: number; video: boolean }[] = [];
  const waiting: { packet: Fragment; dts: bigint; shift: bigint; bytes: number }[] = [];
  let waitingBytes = 0;
  let state: State = 'arming';
  let reason: string | undefined;
  let filename: string | undefined;
  let queued = 0,
    accepted = 0,
    written = 0,
    sequence = 0;
  let videoOrigin: bigint | undefined;
  let videoEnd = 0n,
    audioEnd = 0n,
    acceptedAudioEnd = 0n;
  let audioSeen = false,
    videoWritten = false;
  let sealingAudio = false;
  // The clock of every window of an archive starts at zero. After a move to the next one, `shift` places its
  // video straight after the recorded part, and its sound at the same distance.
  let shift = 0n;
  let audioShift = 0n;
  let joining: 'video' | 'audio' | undefined;
  const initial = init.bytes(includeAudio);
  const videoScale = BigInt(init.video.timescale);
  const audioScale = BigInt(audio?.timescale ?? 1);
  let finish!: () => void;
  const done = new Promise<void>(resolve => {
    finish = resolve;
  });
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout>;

  function armTimeout() {
    clearTimeout(timer);
    timer = setTimeout(() => stop(state === 'arming' ? 'noKeyframe' : 'sourceStalled'), limits.stallMs).unref();
  }

  function audioTailMs() {
    const audioOrigin = ((videoOrigin ?? 0n) * audioScale) / videoScale;
    const end = acceptedAudioEnd > audioOrigin ? acceptedAudioEnd : audioOrigin;
    return ((videoEnd * audioScale - end * videoScale) * 1000n) / (videoScale * audioScale);
  }

  function closeAudio() {
    if (audio && audioSeen && audioTailMs() > audioTailLimitMs) reason ??= 'recordingAudioClock';
    sealingAudio = false;
    clearTimeout(timer);
    waiting.length = 0;
    waitingBytes = 0;
    wake?.();
  }

  function stop(issue?: string) {
    if (state === 'finalizing' && sealingAudio && issue) {
      if (issue !== 'sourceClosed' && issue !== 'serviceStopping') reason ??= issue;
      return closeAudio();
    }
    if (state !== 'arming' && state !== 'recording') return;
    reason = issue;
    state = 'finalizing';
    clearTimeout(timer);
    if (audio && !issue && audioTailMs() > audioTailTargetMs) {
      // Fix the video boundary immediately. A camera may still be delivering
      // audio with a source timestamp inside that boundary.
      sealingAudio = true;
      timer = setTimeout(closeAudio, audioDrainMs).unref();
      return;
    }
    closeAudio();
  }

  function enqueue(parts: Buffer[], video: boolean) {
    const bytes = parts.reduce((size, part) => size + part.length, 0);
    if (accepted + bytes > limits.maxBytes) {
      stop('recordingSizeLimit');
      return false;
    }
    if (queued + bytes > limits.queueBytes || queue.length > 4096) {
      stop('recordingBacklog');
      return false;
    }
    accepted += bytes;
    queued += bytes;
    queue.push({ parts, bytes, video });
    wake?.();
    return true;
  }

  function flushAudio() {
    if (!audio || videoOrigin === undefined) return;
    const origin = (videoOrigin * audioScale + videoScale - 1n) / videoScale;
    const end = (videoEnd * audioScale) / videoScale;
    while (waiting.length && (state === 'recording' || sealingAudio)) {
      const next = waiting[0]!;
      const { packet, dts } = next;
      if (dts >= origin && dts + packet.duration > end) break;
      waiting.shift();
      waitingBytes -= next.bytes;
      if (dts < origin) continue;
      if (!enqueue(packet.rebase(origin - next.shift, ++sequence), false)) return;
      acceptedAudioEnd = dts + packet.duration;
      audioSeen = true;
    }
  }

  function receive(bytes: Buffer) {
    if (state !== 'arming' && state !== 'recording' && !sealingAudio) return;
    try {
      const packet = recordingFragment(bytes);
      if (packet.id === init.video.id) {
        if (sealingAudio) return;
        if (packet.duration > videoScale) return stop('recordingMediaInvalid');
        if (videoOrigin === undefined) {
          if (!packet.keyframe(init.video)) return;
          videoOrigin = packet.dts;
          videoEnd = videoOrigin;
          if (!enqueue([initial], false)) return;
          state = 'recording';
        } else if (joining === 'video') {
          if (!packet.keyframe(init.video)) return;
          shift = videoEnd - packet.dts;
          audioShift = (shift * audioScale) / videoScale;
          joining = audioEnd ? 'audio' : undefined;
        } else if (packet.dts + shift !== videoEnd) return stop('recordingClockChanged');
        if (!enqueue(packet.rebase(videoOrigin - shift, ++sequence), true)) return;
        videoEnd = packet.dts + shift + packet.duration;
        armTimeout();
      } else if (audio && packet.id === audio.id && videoOrigin !== undefined) {
        if (joining === 'video') return;
        const dts = packet.dts + audioShift;
        if (joining === 'audio') {
          // The sound of the two windows can overlap, or leave a short silence between them.
          if (dts < audioEnd) return;
          audioEnd = dts;
          joining = undefined;
        }
        if (packet.duration > audioScale || (audioEnd && dts !== audioEnd)) return stop('recordingClockChanged');
        audioEnd = dts + packet.duration;
        if (sealingAudio && audioEnd * videoScale > videoEnd * audioScale) return closeAudio();
        waitingBytes += bytes.length;
        if (
          waitingBytes > mib ||
          waiting.length >= 256 ||
          audioEnd * videoScale > (videoEnd + videoScale) * audioScale
        ) {
          return stop('recordingAudioClock');
        }
        waiting.push({ packet, dts, shift: audioShift, bytes: bytes.length });
      } else if (packet.id !== init.audio?.id) return stop('recordingMediaInvalid');
      flushAudio();
      if (sealingAudio && audioTailMs() <= audioTailTargetMs) return closeAudio();
      if (audio && videoOrigin !== undefined) {
        const audioCursor = audioEnd * videoScale;
        const armingCursor = videoOrigin * audioScale;
        const lag = videoEnd * audioScale - (audioCursor > armingCursor ? audioCursor : armingCursor);
        if (lag > videoScale * audioScale * 2n) stop('recordingAudioClock');
      }
    } catch {
      stop('recordingMediaInvalid');
    }
  }

  async function checkSpace() {
    const space = await statfs(directory, { bigint: true });
    if (space.bavail * space.bsize < reserve + BigInt(limits.queueBytes))
      throw new DeviceError('recordingDiskFull', 507);
  }

  async function save() {
    let output: FileHandle | undefined;
    try {
      while (queue.length || sealingAudio || state === 'arming' || state === 'recording') {
        const item = queue[0];
        if (!item) {
          await new Promise<void>(resolve => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        if (!output) {
          await mkdir(directory, { recursive: true });
          await checkSpace();
          output = await open(partialPath, 'wx', 0o600);
        } else if (Math.floor(written / (32 * mib)) !== Math.floor((written + item.bytes) / (32 * mib)))
          await checkSpace();
        await write(output, item.parts);
        queue.shift();
        queued -= item.bytes;
        written += item.bytes;
        videoWritten ||= item.video;
      }
      if (audio && videoWritten && !audioSeen) reason ??= 'recordingAudioMissing';
      if (output && videoWritten) await output.sync();
    } catch (error) {
      reason = error instanceof DeviceError ? error.message : 'recordingWriteFailed';
      stop(reason);
      await output?.truncate(written).catch(() => {});
    } finally {
      clearTimeout(timer);
      queue.length = 0;
      waiting.length = 0;
      await output?.close().catch(() => {
        reason ??= 'recordingWriteFailed';
      });
      if (videoWritten && !reason) {
        // Publish without allowing a preexisting destination to be overwritten.
        try {
          await link(partialPath, readyPath);
          filename = finalName;
          await unlink(partialPath).catch(() => {});
        } catch {
          reason = 'recordingPublishFailed';
        }
      }
      if (videoWritten) filename ??= partialName;
      else if (output) await unlink(partialPath).catch(() => {});
      state = filename === finalName ? 'ready' : filename ? 'partial' : 'failed';
      reason ??= state === 'failed' ? 'noKeyframe' : undefined;
      released();
      finish();
    }
  }

  /** What follows comes from another window of the same camera. */
  function follow(next: Init) {
    if (state !== 'arming' && state !== 'recording') return;
    if (!init.bytes(true).equals(next.bytes(true))) throw new DeviceError('recordingSourceChanged', 409);
    if (videoOrigin !== undefined) joining = 'video';
    armTimeout();
  }

  armTimeout();
  void save();
  return {
    id,
    owner,
    done,
    stop,
    receive,
    follow,
    status() {
      const durationMs = videoOrigin === undefined ? 0 : Number(((videoEnd - videoOrigin) * 1000n) / videoScale);
      return { id, state, reason, audio: Boolean(audio), durationMs, filename };
    },
  };
}

export function liveRecordings(
  directory: string,
  { maxBytes = 10 * 1024 * mib, queueBytes = 16 * mib, stallMs = 12000 } = {},
) {
  const active = new Map<string, ReturnType<typeof recordingFile>>();
  const captured = new Set<string>();
  const byId = new Map<string, ReturnType<typeof recordingFile>>();
  const tickets = new Map<string, { filename: string; expires: number }>();
  let closed = false;

  function get(id: string, owner: Owner) {
    const recording = byId.get(id);
    if (
      !recording ||
      recording.owner.camera !== owner.camera ||
      recording.owner.tab !== owner.tab ||
      recording.owner.view !== owner.view ||
      recording.owner.generation !== owner.generation
    ) {
      throw new DeviceError('recordingNotFound', 404);
    }
    return recording;
  }

  return {
    start(id: string, owner: Owner, init: Init, audio: boolean, source = owner.camera) {
      if (byId.has(id)) return get(id, owner).status();
      if (closed || active.size >= simultaneous || active.has(owner.generation) || captured.has(source))
        throw new DeviceError('recordingBusy', 409);
      const held = { ...owner };
      const recording = recordingFile(directory, id, held, init, audio, { maxBytes, queueBytes, stallMs }, () => {
        active.delete(held.generation);
        captured.delete(source);
        for (const [key, entry] of byId) {
          if (byId.size <= 128) break;
          if (terminal(entry.status().state)) byId.delete(key);
        }
      });
      active.set(owner.generation, recording);
      captured.add(source);
      byId.set(id, recording);
      return recording.status();
    },
    receive(generation: string, bytes: Buffer) {
      const recording = active.get(generation);
      if (recording) recording.receive(Buffer.from(bytes));
    },
    end(generation: string, reason?: string) {
      active.get(generation)?.stop(reason);
    },
    busy(generation: string) {
      return active.has(generation);
    },
    status(id: string, owner: Owner) {
      return get(id, owner).status();
    },
    /** The recording goes on with the frames of another source of the same camera. */
    follow(id: string, owner: Owner, generation: string, init: Init) {
      const recording = get(id, owner);
      recording.follow(init);
      if (active.delete(owner.generation)) active.set(generation, recording);
      recording.owner.generation = generation;
      return recording.status();
    },
    stop(id: string, owner: Owner) {
      const recording = get(id, owner);
      recording.stop();
      return recording.status();
    },
    ticket(id: string, owner: Owner) {
      const { filename } = get(id, owner).status();
      if (!filename) throw new DeviceError('recordingNotReady', 409);
      const key = randomUUID();
      tickets.set(key, { filename, expires: Date.now() + 15000 });
      if (tickets.size > 32) tickets.delete(tickets.keys().next().value!);
      return key;
    },
    async download(ticket: string) {
      const grant = tickets.get(ticket);
      tickets.delete(ticket);
      if (!grant || grant.expires < Date.now()) throw new DeviceError('recordingNotFound', 404);
      const file = await open(join(directory, grant.filename), 'r').catch(() => {
        throw new DeviceError('recordingNotFound', 404);
      });
      return { file, filename: grant.filename };
    },
    async drain() {
      closed = true;
      tickets.clear();
      const pending = [...active.values()];
      for (const entry of pending) entry.stop('serviceStopping');
      await Promise.all(pending.map(entry => entry.done));
    },
  };
}
