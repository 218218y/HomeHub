// What a camera tile keeps while it is on the home page: its place on the screen, the saved choices, and one stream.
import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import { createMsePlayer } from '../../apps/camera/public/mse-player.js';
import { startLiveSession } from '../../apps/camera/public/live-session.js';
import { attachZoom } from '../../apps/camera/public/video-zoom.js';
import { bindFullscreen } from '../../apps/camera/public/fullscreen.js';
import { bindPlaybackActivity } from '../../apps/camera/public/playback-controls.js';
import {
  layoutKey,
  parseLayout,
  savedLiveEngine,
  savedStreamPolicy,
} from '../../apps/camera/public/layout-preference.js';
import { createLiveQualityPreference, liveQualityKey } from '../../apps/camera/public/live-quality-preference.js';
import { boundedJson } from '../../shared/ui/react/bounded-json.mts';
import { shortcutFetch } from './shortcut-request.mts';
import { useSeenReading } from './shortcut-reading.ts';
import type { CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import {
  cameraInventoryPath,
  cameraStreamAllowed,
  decodeCameraShortcut,
  projectCameraShortcut,
  type CameraDirection,
  type CameraShortcut,
  type CameraStream,
} from './camera-shortcut-contract.mts';

export const cameraMediaSource = () =>
  (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;

export const fault = 'השידור הופסק. אפשר לנסות להתחבר שוב.';
const waiting = 'ממתין לווידאו…';
/** `sound`: the picture that this one continues was heard. */
export type Attempt = { id: string; group?: string; url: string; stream: CameraStream; sound?: boolean };
export type Quality = 'auto' | 'low' | 'high';
export const asQuality = (value: unknown): Quality => (value === 'low' || value === 'high' ? value : 'auto');
export type Control =
  { kind: 'step'; direction: CameraDirection } | { kind: 'quality'; quality: Exclude<Quality, 'auto'> };
export type Player = ReturnType<typeof createMsePlayer>;

function readLayout(gateway: boolean) {
  try {
    return gateway ? parseLayout(localStorage.getItem(layoutKey)) : null;
  } catch {
    return null;
  }
}

export async function request(path: string, signal: AbortSignal, body?: object, action?: Control['kind']) {
  const response = await shortcutFetch(path, {
    signal,
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(action && { 'X-Camera-Action': action }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Camera shortcut unavailable');
  }
  return boundedJson(response, signal, body ? 4096 : 1024 * 1024);
}

/** The stream that is open now. */
export interface OpenStream {
  player: Player;
  signal: AbortSignal;
  resume: () => void;
  dispose: () => void;
}
export type Viewer = ReturnType<typeof bindFullscreen>;
export type Zoom = ReturnType<typeof attachZoom>;

export function useFullscreen(
  stage: RefObject<HTMLDivElement | null>,
  screen: RefObject<HTMLDivElement | null>,
  fullscreen: RefObject<HTMLButtonElement | null>,
  viewer: RefObject<Viewer | undefined>,
  zoom: RefObject<Zoom | undefined>,
) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const host = stage.current,
      picture = screen.current,
      button = fullscreen.current;
    if (!host || !picture || !button) return;
    const lifetime = new AbortController();
    const controls = bindFullscreen(host, button, full => {
      zoom.current?.setMode(full ? 'fullscreen' : 'page');
      setExpanded(full);
    });
    bindPlaybackActivity(picture, { signal: lifetime.signal });
    viewer.current = controls;
    return () => {
      lifetime.abort();
      viewer.current = undefined;
      void controls.close(false);
    };
  }, [stage, screen, fullscreen, viewer, zoom]);
  return expanded;
}

/** The layout that was saved in the camera page, followed while it changes in another tab. */
export function useSavedLayout(gateway: boolean) {
  const [layout, setLayout] = useState(() => readLayout(gateway));
  useEffect(() => {
    if (!gateway) return;
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === layoutKey || event.key === null))
        setLayout(readLayout(gateway));
    };
    const refreshLayout = () => setLayout(readLayout(gateway));
    window.addEventListener('storage', sync);
    window.addEventListener('pageshow', refreshLayout);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener('pageshow', refreshLayout);
    };
  }, [gateway]);
  return layout;
}

/** The quality that was chosen for this camera, shared with the camera page. */
export function useSavedQuality(id: string, layer: RefObject<HTMLDivElement | null>) {
  const [preference] = useState(() => {
    try {
      return createLiveQualityPreference(localStorage);
    } catch {
      return createLiveQualityPreference(undefined);
    }
  });
  const [quality, setQuality] = useState<Quality>(() => asQuality(preference.valueFor(id)));
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== liveQualityKey && event.key !== null) return;
      try {
        if (event.storageArea === localStorage && preference.sync(localStorage.getItem(liveQualityKey))) {
          setQuality(asQuality(preference.valueFor(id)));
        }
      } catch {
        /* Browser storage is optional. */
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [id, preference]);
  return {
    quality,
    setQuality(value: Quality) {
      setQuality(value);
      preference.setCamera(id, value);
    },
    /** What the camera is asked for. By itself it follows the size of the tile. */
    profile(value: Quality) {
      if (value !== 'auto') return value;
      return (layer.current?.clientWidth ?? 0) * Math.min(2, window.devicePixelRatio || 1) <= 520 ? 'low' : 'high';
    },
  };
}

/** The camera's name, power and abilities, read again and again while the tile is seen. */
export function useCameraReading({
  id,
  gateway,
  local,
  mount,
  visible,
  refresh,
}: {
  id: string;
  gateway: boolean;
  local: string;
  mount: string;
  visible: boolean;
  refresh: number;
}) {
  const read = useCallback(
    async (signal: AbortSignal) => {
      const payload = await request(gateway ? mount + cameraInventoryPath(id) : local, signal);
      return gateway ? projectCameraShortcut(id, payload) : decodeCameraShortcut(id, payload);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [id, local, mount, gateway, refresh],
  );
  return useSeenReading(read, 6000, 9000, id, visible);
}

/**
 * Whether the tile has its place on the screen, and whether it is seen there: another browser tab hides it and takes
 * nothing from its place. `onHide` runs when it loses the place, and hears whether the whole page is left.
 */
export function useOnScreen(layer: RefObject<HTMLDivElement | null>, onHide: (leaving: boolean) => void) {
  const [placed, setPlaced] = useState(false);
  const [visible, setVisible] = useState(false);
  const hidden = useEffectEvent(onHide);
  useEffect(() => {
    const node = layer.current;
    if (!node) return;
    let inView = false;
    const hide = (leaving = false) => {
      hidden(leaving);
      setPlaced(false);
      setVisible(false);
    };
    const leave = () => hide(true);
    const update = () => {
      if (!inView) return hide();
      setPlaced(true);
      setVisible(!document.hidden);
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        inView = entry?.isIntersecting === true;
        update();
      },
      { threshold: 0.01 },
    );
    observer.observe(node);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', update);
    };
  }, [layer]);
  return { placed, visible };
}

/** The engine of the next stream: the one that was chosen in the camera page, when this camera has it. */
export function engineFor(camera: CameraShortcut | null | undefined, layout: ReturnType<typeof readLayout>) {
  if (savedLiveEngine(layout) === 'go2rtc' && camera?.go2rtc) return 'go2rtc';
  return camera?.direct ? 'xiaomi' : 'go2rtc';
}

export function canPlay(camera: CameraShortcut | null | undefined, engine: CameraStream['mode']) {
  if (camera?.freshness !== 'current' || camera.power !== 'allowed') return false;
  return engine === 'xiaomi' ? camera.direct : camera.go2rtc;
}

/** Whether the camera is the one that the stream was opened for, and still lets it play. */
export function stillAllowed(camera: CameraShortcut | null | undefined, { id, group, stream }: Attempt) {
  return camera?.id === id && camera.group === group && cameraStreamAllowed(camera, stream);
}

/** What a new stream asks of the camera. */
export function chooseStream(
  camera: CameraShortcut,
  choice: {
    mode: CameraStream['mode'];
    tab: string;
    control: boolean;
    dual: boolean;
    quality: Exclude<Quality, 'auto'>;
  },
): CameraStream {
  const { mode, tab, control, dual, quality } = choice;
  if (mode === 'go2rtc') return { mode, tab, ...(control && camera.go2rtcRecording && { owner: crypto.randomUUID() }) };
  return {
    mode,
    tab,
    owner: crypto.randomUUID(),
    ...(camera.shared && dual && { dual: true }),
    ...(camera.qualities && { quality }),
  };
}

/** How long a hidden page keeps its picture when the camera page is set to save data. */
const backgroundMs = 60_000;
/** A picture that breaks this soon after the page is seen again was lost while it was hidden. */
const returnMs = 15_000;

/**
 * A picture goes on in a hidden page, as it does in the camera page and by the choice that was made there. The result
 * tells whether a stream that failed was lost because of that, and then it opens again once.
 */
export function useHiddenPage({
  placed,
  visible,
  layout,
  session,
  suspend,
}: {
  placed: boolean;
  visible: boolean;
  layout: ReturnType<typeof readLayout>;
  session: RefObject<OpenStream | undefined>;
  suspend: () => void;
}) {
  const returning = useRef(false);
  const close = useRef(suspend);
  close.current = suspend;
  const economy = savedStreamPolicy(layout) === 'economy';
  useEffect(() => {
    if (!placed) return;
    if (visible) {
      // The browser may have paused a picture that nobody saw.
      if (returning.current) session.current?.player.resume();
      const settled = setTimeout(() => (returning.current = false), returnMs);
      return () => clearTimeout(settled);
    }
    returning.current = true;
    if (!economy) return;
    const saving = setTimeout(() => close.current(), backgroundMs);
    return () => clearTimeout(saving);
  }, [placed, visible, economy, session]);
  return useCallback(() => {
    if (!returning.current) return false;
    returning.current = false;
    close.current();
    return true;
  }, []);
}

/** Opens the stream of one attempt in the tile, and reports what becomes of it. */
export function openStream({
  Source,
  attempt,
  node,
  surface,
  viewer,
  zoom,
  media,
  pending,
  session,
  report,
}: {
  Source: typeof MediaSource;
  attempt: Attempt;
  node: HTMLDivElement;
  surface: HTMLDivElement;
  viewer: RefObject<Viewer | undefined>;
  zoom: RefObject<Zoom | undefined>;
  media: RefObject<CameraShortcutMediaControls | undefined>;
  pending: RefObject<{ kind: Control['kind']; abort: AbortController } | undefined>;
  session: RefObject<OpenStream | undefined>;
  report: {
    playing: (value: boolean) => void;
    blocked: (value: boolean) => void;
    sound: (value: boolean) => void;
    status: (value: string) => void;
    resolution: (value: string) => void;
    failed: (reason: string | undefined) => void;
  };
}) {
  const playback = startLiveSession<Player>({
    open: (visible, fail) =>
      createMsePlayer(Source, node, attempt.url, visible, fail, attempt.stream.mode === 'xiaomi', attempt.sound),
    visible: () => !document.hidden,
    failed: report.failed,
    playing() {
      playback.setDeadline();
      report.playing(true);
      report.blocked(false);
      report.status('בשידור חי');
    },
    stalled() {
      report.playing(false);
      report.status(waiting);
      playback.setDeadline(8000, 'playbackStalled');
    },
    autoMuted: () => report.sound(false),
    resized: video => {
      const { videoWidth, videoHeight } = video;
      report.resolution(videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : '');
    },
    blocked() {
      playback.setDeadline();
      report.blocked(true);
      report.status('לחצו לנגן כדי להתחיל צפייה');
    },
  });
  const pictureZoom = attachZoom(
    surface,
    node,
    () => !playback.signal.aborted && !!playback.player.video.videoWidth,
    playback.signal,
  );
  zoom.current = pictureZoom;
  pictureZoom.setMode(viewer.current?.active ? 'fullscreen' : 'page');
  playback.signal.addEventListener(
    'abort',
    () => {
      if (zoom.current === pictureZoom) zoom.current = undefined;
    },
    { once: true },
  );
  playback.setDeadline(25_000, 'initialFrameTimeout');
  const activeSession = {
    player: playback.player,
    signal: playback.signal,
    resume() {
      playback.setDeadline(25_000, 'initialFrameTimeout');
      playback.player.resume();
    },
    dispose() {
      if (playback.signal.aborted) return;
      media.current?.close(playback.player);
      pending.current?.abort.abort();
      pending.current = undefined;
      session.current = undefined;
      playback.dispose();
    },
  };
  session.current = activeSession;
  return activeSession.dispose;
}

/** What the tile says instead of a picture. */
export function explain(
  camera: CameraShortcut | null | undefined,
  {
    loading,
    current,
    ready,
    playing,
    status,
  }: { loading: boolean; current: boolean; ready: boolean; playing: boolean; status: string },
) {
  return !camera
    ? loading
      ? 'בודק את המצלמה…'
      : 'המצלמה שנבחרה אינה זמינה'
    : !current
      ? 'ממתין לאימות המצלמה'
      : camera.power === 'pending'
        ? 'מצב ההפעלה טרם אומת'
        : camera.power === 'off'
          ? 'המצלמה כבויה'
          : !ready
            ? 'השידור אינו זמין כרגע'
            : playing && status === 'בשידור חי'
              ? ''
              : status;
}
