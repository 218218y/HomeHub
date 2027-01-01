// The recordings of a camera on its tile. They are the same as on the camera page: the timeline opens over the live
// picture and its list is read beside it, and only a recording that is chosen takes the camera from the picture.
import { useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { bindCardReview } from '../../apps/camera/public/camera-card-review.js';
import { warmCatalog } from '../../apps/camera/public/catalog-warmup.js';
import { readCameraPreferences } from '../../apps/camera/public/layout-preference.js';
import { mountCardWorkspace } from '../../apps/camera/web/archive-workspace.tsx';
import { IconAsset } from '../../shared/ui/react/Icon.tsx';
import type { CameraShortcut } from './camera-shortcut-contract.mts';
import type { CameraGroups, CardReview, ListTile } from './camera-shortcut-groups.ts';
import type { CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import type { Viewer } from './camera-shortcut-stream.ts';
import { shortcutFetch } from './shortcut-request.mts';

type Options = {
  camera: CameraShortcut | null | undefined;
  groups: CameraGroups;
  gateway: boolean;
  control: boolean;
  /** The address of the camera service for this tile. */
  service: string;
  /** What is known of the camera is true now, so that it may be asked for something. */
  current: boolean;
  visible: boolean;
  expanded: boolean;
  playing: boolean;
  /** The picture plays, or returns by itself. */
  wanted: boolean;
  sound: boolean;
  setSound: (sound: boolean) => void;
  cancelMove: () => void;
  stage: RefObject<HTMLDivElement | null>;
  screen: RefObject<HTMLDivElement | null>;
  viewer: RefObject<Viewer | undefined>;
  media: RefObject<CameraShortcutMediaControls | undefined>;
};

const inUse = 'פעולה אחרת במצלמה עדיין מתבצעת. נסו שוב בעוד רגע.';

export function useCardReview(options: Options) {
  const { camera, groups, control, current, visible, expanded, playing, wanted, service } = options;
  const iconAsset = useContext(IconAsset);
  const latest = useRef(options);
  latest.current = options;
  const bound = useRef<{ review: CardReview; id: string; group: string } | undefined>(undefined);
  const opened = useRef(false);
  const list = useRef<ListTile | undefined>(undefined);
  const liveSince = useRef<number | undefined>(undefined);
  const [engaged, setEngaged] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);

  /** The camera may be asked for its recordings now. */
  function usable() {
    const { camera, current } = latest.current;
    return current && camera?.recordings && camera.group && camera.power === 'allowed' ? camera : undefined;
  }

  function bind({ id }: CameraShortcut, group: string) {
    const { stage, screen, gateway, service } = latest.current;
    const card = stage.current,
      picture = screen.current;
    if (!card || !picture) return;
    let release: (() => void) | undefined;
    const target = {
      id,
      card,
      get features() {
        const { camera, gateway } = latest.current;
        return {
          recordings: true,
          group,
          direct: camera?.direct === true,
          eventMetadata: camera?.eventMetadata === true,
          archiveRecording: gateway && camera?.archiveRecording === true,
        };
      },
      get live() {
        return latest.current.playing;
      },
      get wanted() {
        return latest.current.wanted;
      },
      get soundEnabled() {
        return latest.current.sound;
      },
      set soundEnabled(sound) {
        latest.current.setSound(sound);
      },
      audioBlocked: false,
      archiveVolume: undefined as number | undefined,
      talk: { stopAndConfirm: async () => (await latest.current.media.current?.stopTalk()) ?? true },
      cancelMove: () => latest.current.cancelMove(),
      tile: {
        screen: picture,
        closeQuality: () => picture.querySelector<HTMLElement>('.tile-quality-menu:popover-open')?.hidePopover(),
        update: (patch: { timelineOpen: boolean }) => setTimelineOpen(patch.timelineOpen),
      },
    };
    const review: CardReview = bindCardReview(target, {
      mount: service,
      ...(!gateway && { fetcher: shortcutFetch }),
      workspace: (card, dock, actions, initial) => mountCardWorkspace(card, dock, actions, initial, iconAsset),
      zoomMode: () => (latest.current.viewer.current?.active ? 'fullscreen' : 'page'),
      recordAudio: gateway && latest.current.control ? () => true : undefined,
      siblings: camera => [camera],
      cancelFocusRequest() {},
      async releaseControl() {
        groups.leaveRecording(group, review);
        if (groups.blocked(group)) throw new Error(inUse);
        await latest.current.media.current?.stopRecording();
      },
      defaultVolume: () => readCameraPreferences().volume / 100,
      warmingUp: () => groups.lists.reads(list.current),
      phaseChanged: () => setEngaged(bound.current?.review.engaged ?? false),
      scheduleCatalogueRefresh: groups.lists.wake,
      claim() {
        release = groups.claim(group);
        if (!release) throw new Error(inUse);
        groups.stop(group, true);
      },
      release() {
        release?.();
        release = undefined;
      },
      browse() {
        location.assign((gateway ? service : '') + '/cameras/recordings/?camera=' + encodeURIComponent(id));
      },
    });
    bound.current = { review, id, group };
    return review;
  }

  function close() {
    const review = bound.current?.review;
    if (!review || !opened.current) return;
    opened.current = false;
    groups.closedReview(review);
    review.close();
  }

  function unbind() {
    close();
    bound.current?.review.dispose();
    bound.current = undefined;
  }

  function open() {
    const camera = usable();
    if (!camera?.group) return;
    if (bound.current && (bound.current.id !== camera.id || bound.current.group !== camera.group)) unbind();
    const review = bound.current?.review ?? bind(camera, camera.group);
    if (!review) return;
    if (!opened.current) {
      opened.current = true;
      groups.openReview(review, close);
      review.open(latest.current.viewer.current?.active === true);
    }
    return review;
  }

  /** The recordings draw at once, which React allows only after it has shown this tile. */
  const afterPaint = (work: () => void) => queueMicrotask(work);

  const { id, group, recordings, catalogWarmup, power } = camera ?? {};
  useEffect(() => {
    const known = bound.current;
    if (!known || !camera) return;
    if (known.id !== id || known.group !== group || !recordings || power !== 'allowed') afterPaint(unbind);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only another camera, or one that has no recordings now, ends the review.
  }, [id, group, recordings, power]);
  // Another role sees other buttons in the recordings.
  useEffect(() => () => afterPaint(unbind), [control, service, iconAsset]); // eslint-disable-line react-hooks/exhaustive-deps -- As above.

  useEffect(() => {
    afterPaint(() => {
      if (expanded) open()?.setFullscreen(true);
      else if (opened.current) bound.current?.review.setFullscreen(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Follows the full screen only.
  }, [expanded]);
  useEffect(() => {
    liveSince.current = playing ? performance.now() : undefined;
    if (playing) groups.lists.wake(1800);
  }, [groups, playing]);
  useEffect(() => {
    if (opened.current) afterPaint(() => bound.current?.review.updateLive());
  }, [playing, wanted]);

  useEffect(() => {
    if (!id || !control || !catalogWarmup) return;
    const tile: ListTile = {
      liveSince: () => liveSince.current,
      timelineOpen: () => opened.current && bound.current?.review.timelineVisible === true,
      allowed() {
        const camera = latest.current.visible ? usable() : undefined;
        return camera?.id === id && camera.addressStatus === 'ready' && !groups.blocked(camera.group);
      },
      read: signal => warmCatalog(service, id, signal, shortcutFetch),
      changed: updated => bound.current?.review.backgroundChanged(updated),
    };
    list.current = tile;
    const remove = groups.lists.add(tile);
    return () => {
      list.current = undefined;
      remove();
    };
  }, [groups, id, control, catalogWarmup, service]);
  useEffect(() => {
    if (visible && current) groups.lists.wake(1800);
  }, [groups, visible, current]);

  return {
    engaged,
    timelineOpen,
    /** The pointer came to the edge where the timeline waits. */
    approachTimeline() {
      if (!opened.current) open()?.revealTimeline();
      groups.lists.wake(400);
    },
    toggleTimeline() {
      open()?.toggleTimeline();
      groups.lists.wake(400);
    },
    /** The tile left the screen. A recording that plays goes on, as it does on the camera page. */
    leaveScreen() {
      if (!bound.current?.review.engaged) close();
    },
    close,
  };
}
