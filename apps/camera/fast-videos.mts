// Fast videos of the recordings: which are wanted, which are done, and the work on the next one. The work goes on only
// while nobody uses the camera, and continues from the last picture after any interruption.
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CameraTarget } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { keptPictures, type KeptPictures } from './fast-video-file.mts';
import type { ReadPictures } from './fast-video-reader.mts';
import {
  endedHours,
  mostPlans,
  mostVideos,
  picturesPerSecond,
  pictureMoments,
  validHours,
  validPlan,
  type FastVideoHours,
  type FastVideoPlan,
  type FastVideoReport,
  type FastVideoView,
} from './fast-video-rules.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';

interface Video extends FastVideoHours {
  id: string;
  camera: string;
  created: number;
  plan?: string;
  state: 'open' | 'ready' | 'failed';
  pictures: number;
  bytes: number;
  problem?: string;
}
interface Plan extends FastVideoPlan {
  id: string;
  camera: string;
  /** The end of the last hours that were taken care of. */
  through: number;
}
export interface FastVideoCamera {
  target: CameraTarget;
  /** Runs the reading while the camera is free, and does not call it otherwise. */
  whileIdle: (signal: AbortSignal, read: (signal: AbortSignal) => Promise<void>) => Promise<void>;
}
interface Options {
  directory: string;
  /** The camera behind a lasting identity, or nothing when it is not configured now. */
  camera: (identity: string) => Promise<FastVideoCamera | undefined>;
  read: ReadPictures;
  now?: () => number;
  freeBytes?: (directory: string) => Promise<number>;
}
export type FastVideos = ReturnType<typeof fastVideos>;

const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** The camera closes the last file of the hours only some time after them. */
const settleSeconds = 150;
const restSeconds = 15;
const longestRest = 30 * 60;
/** A camera that cannot be read for so long gives what it has given. */
const giveUpSeconds = 2 * 24 * 60 * 60;
const reserve = 2 * 1024 ** 3;

async function availableBytes(directory: string) {
  const { bavail, bsize } = await statfs(directory);
  return bavail * bsize;
}

export function fastVideos({
  directory,
  camera,
  read,
  now = () => Date.now() / 1000,
  freeBytes = availableBytes,
}: Options) {
  const list = pathToFileURL(join(directory, 'list.json'));
  const inTurn = serialSettings();
  const closing = new AbortController();
  /** When a video may be tried again, and how often it failed in a row. */
  const waits = new Map<string, { until: number; failures: number }>();
  let loaded: Promise<{ videos: Video[]; plans: Plan[] }> | undefined;
  let current: { id: string; progress: number; stop: AbortController; done: Promise<void> } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let round: Promise<void> | undefined;

  const file = (video: Pick<Video, 'id'>, kind: 'pictures' | 'new.mp4' | 'mp4') =>
    join(directory, video.id + '.' + kind);

  function state() {
    loaded ??= readSettings(list).then(saved => {
      const { videos = [], plans = [] } = saved as { videos?: Video[]; plans?: Plan[] };
      if (!Array.isArray(videos) || !Array.isArray(plans) || ![...videos, ...plans].every(item => id.test(item?.id)))
        throw new SyntaxError('Invalid list of fast videos');
      return { videos, plans };
    });
    // A list that could not be read is tried again, and never replaced by an empty one.
    loaded.catch(() => {
      loaded = undefined;
    });
    return loaded.catch(() => {
      throw new DeviceError('fastVideosUnreadable', 503);
    });
  }

  /** Changes the list, on the disk first. */
  const change = <Result,>(edit: (draft: { videos: Video[]; plans: Plan[] }) => Result) =>
    inTurn(async () => {
      const draft = structuredClone(await state());
      const result = edit(draft);
      await writeSettings(list, draft);
      loaded = Promise.resolve(draft);
      return result;
    });
  const update = (video: Video, patch: Partial<Video>) =>
    change(({ videos }) => {
      const entry = videos.find(item => item.id === video.id);
      if (entry) Object.assign(entry, patch);
    });

  /** Orders the videos of plans whose hours ended since the last look. */
  async function followPlans() {
    const at = now();
    const { plans } = await state();
    if (!plans.some(plan => endedHours(plan, plan.through, at).length)) return;
    await change(draft => {
      for (const plan of draft.plans)
        for (const { from, to } of endedHours(plan, plan.through, at)) {
          plan.through = to;
          if (draft.videos.filter(video => video.camera === plan.camera).length < mostVideos)
            draft.videos.push(blank(plan.camera, { from, to, length: plan.length }, plan.id));
        }
    });
  }

  const blank = (owner: string, { from, to, length }: FastVideoHours, plan?: string): Video => ({
    id: randomUUID(),
    camera: owner,
    from,
    to,
    length,
    created: Math.floor(now()),
    ...(plan && { plan }),
    state: 'open',
    pictures: 0,
    bytes: 0,
  });

  /** Ends the work on a video with the pictures that it has. */
  async function publish(video: Video, pictures: KeptPictures, problem = 'fastVideoEmpty') {
    if (pictures.count < 2) return update(video, { state: 'failed', problem });
    const bytes = await pictures.save(file(video, 'new.mp4'), picturesPerSecond);
    await rename(file(video, 'new.mp4'), file(video, 'mp4'));
    await update(video, { state: 'ready', pictures: pictures.count, bytes });
  }

  /** Reads the pictures that are still missing. Resolves to false when the camera was not free for all of them. */
  async function collect(video: Video, pictures: KeptPictures, stop: AbortSignal) {
    const source = await camera(video.camera);
    if (!source) throw new DeviceError('fastVideoCameraMissing', 404);
    const moments = pictureMoments(video);
    const first = pictures.last + 1;
    let idle: AbortSignal | undefined;
    let complete = false;
    current!.progress = first / moments.length;
    try {
      await source.whileIdle(stop, async signal => {
        idle = signal;
        await read(source.target, video, signal, async reader => {
          for (let i = first; i < moments.length; i++) {
            signal.throwIfAborted();
            if ((i - first) % 50 === 0 && (await freeBytes(directory)) < reserve)
              throw new DeviceError('fastVideoDiskFull', 507);
            const found = await reader.at(moments[i]!);
            if (found) await pictures.add(i, found.format, found.picture);
            current!.progress = (i + 1) / moments.length;
          }
          complete = true;
        });
      });
    } catch (error) {
      // Somebody began to use the camera. The pictures that were read stay.
      if (stop.aborted || !idle?.aborted) throw error;
    }
    return complete;
  }

  /** One attempt at a video. What it does not finish waits for a later round. */
  async function make(video: Video, stop: AbortSignal) {
    const pictures = await keptPictures(file(video, 'pictures'));
    let settled = false;
    try {
      let failures = 0;
      let problem = 'fastVideoWaits';
      try {
        settled = await collect(video, pictures, stop);
        if (settled) await publish(video, pictures);
      } catch (error) {
        if (stop.aborted) throw error;
        problem = error instanceof DeviceError ? error.message : 'fastVideoWriteFailed';
        failures = (waits.get(video.id)?.failures ?? 0) + 1;
        settled = !settled && now() > Math.max(video.to, video.created) + giveUpSeconds;
        if (settled) await publish(video, pictures, problem);
      }
      if (settled) waits.delete(video.id);
      else {
        const rest = failures ? Math.min(longestRest, 30 * 2 ** failures) : restSeconds;
        waits.set(video.id, { until: now() + rest, failures });
        if (video.problem !== problem) await update(video, { problem });
      }
    } finally {
      await pictures.close();
    }
    if (settled) await rm(file(video, 'pictures'), { force: true });
  }

  async function work() {
    await followPlans();
    for (;;) {
      const at = now();
      const next = (await state()).videos
        .filter(video => video.state === 'open' && video.to + settleSeconds <= at)
        .find(video => (waits.get(video.id)?.until ?? 0) <= at);
      if (!next || closing.signal.aborted) return;
      const stop = new AbortController();
      const done = make(next, AbortSignal.any([stop.signal, closing.signal]));
      current = { id: next.id, progress: 0, stop, done };
      try {
        await done;
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally {
        current = undefined;
      }
    }
  }

  /** Looks for work now, and again every few seconds. */
  function look() {
    clearTimeout(timer);
    if (closing.signal.aborted) return;
    round ??= work()
      .catch(() => {})
      .finally(() => {
        round = undefined;
        if (!closing.signal.aborted) timer = setTimeout(look, restSeconds * 1000).unref();
      });
  }

  function view(video: Video): FastVideoView {
    const { from, to, length, bytes, pictures, plan, problem } = video;
    const working = video.state === 'open' && current?.id === video.id;
    const waiting = video.to + settleSeconds > now() ? 'scheduled' : 'waiting';
    return {
      id: video.id,
      from,
      to,
      length,
      planned: plan !== undefined,
      state: video.state !== 'open' ? video.state : working ? 'working' : waiting,
      progress: video.state === 'ready' ? 1 : working ? current!.progress : 0,
      seconds: pictures / picturesPerSecond,
      bytes,
      ...(problem && video.state !== 'ready' && !working && { problem }),
    };
  }

  const own = (video: Video | undefined, owner: string) => {
    if (video?.camera !== owner) throw new DeviceError('fastVideoMissing', 404);
    return video;
  };

  return {
    /** Begins the work. A process that only proves that it can start does not call it. */
    async start() {
      await mkdir(directory, { recursive: true });
      look();
    },
    async report(owner: string): Promise<FastVideoReport> {
      const { videos, plans } = await state();
      return {
        videos: videos
          .filter(video => video.camera === owner)
          .sort((a, b) => b.from - a.from)
          .map(view),
        plans: plans
          .filter(plan => plan.camera === owner)
          .map(({ id, days, from, to, length }) => ({ id, days, from, to, length })),
      };
    },
    async order(owner: string, { from, to, length }: FastVideoHours) {
      if (!validHours({ from, to, length }, now())) throw new DeviceError('invalidRequest', 400);
      await change(({ videos }) => {
        if (videos.filter(video => video.camera === owner).length >= mostVideos)
          throw new DeviceError('fastVideoLimit', 409);
        videos.push(blank(owner, { from, to, length }));
      });
      look();
    },
    async remove(owner: string, id: string) {
      own(
        (await state()).videos.find(video => video.id === id),
        owner,
      );
      if (current?.id === id) {
        current.stop.abort(new DeviceError('cameraCancelled', 499));
        await current.done.catch(() => {});
      }
      await change(draft => {
        draft.videos = draft.videos.filter(video => video.id !== id);
      });
      waits.delete(id);
      for (const kind of ['pictures', 'new.mp4', 'mp4'] as const) await rm(file({ id }, kind), { force: true });
    },
    async plan(owner: string, { days, from, to, length }: FastVideoPlan) {
      if (!validPlan({ days, from, to, length })) throw new DeviceError('invalidRequest', 400);
      await change(({ plans }) => {
        if (plans.filter(plan => plan.camera === owner).length >= mostPlans)
          throw new DeviceError('fastVideoLimit', 409);
        plans.push({
          id: randomUUID(),
          camera: owner,
          days: [...days].sort(),
          from,
          to,
          length,
          through: Math.floor(now()),
        });
      });
    },
    /** The videos that the plan already made stay. */
    async removePlan(owner: string, id: string) {
      await change(draft => {
        if (!draft.plans.some(plan => plan.id === id && plan.camera === owner))
          throw new DeviceError('fastVideoMissing', 404);
        draft.plans = draft.plans.filter(plan => plan.id !== id);
      });
    },
    async open(owner: string, id: string) {
      const video = own(
        (await state()).videos.find(video => video.id === id),
        owner,
      );
      if (video.state !== 'ready') throw new DeviceError('fastVideoMissing', 404);
      return { path: file(video, 'mp4'), bytes: video.bytes, from: video.from };
    },
    look,
    async close() {
      closing.abort(new DeviceError('cameraCancelled', 499));
      clearTimeout(timer);
      await round;
      await inTurn(() => {});
    },
  };
}
