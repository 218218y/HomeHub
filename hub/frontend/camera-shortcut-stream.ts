// What a camera tile keeps while it is on the home page: its place on the screen, the saved choices, and one stream.
import { useCallback, useEffect, useEffectEvent, useState, type RefObject } from 'react';
import { createMsePlayer } from '../../apps/camera/public/mse-player.js';
import { startLiveSession } from '../../apps/camera/public/live-session.js';
import { attachZoom } from '../../apps/camera/public/video-zoom.js';
import { bindFullscreen } from '../../apps/camera/public/fullscreen.js';
import { bindPlaybackActivity } from '../../apps/camera/public/playback-controls.js';
import { layoutKey, parseLayout } from '../../apps/camera/public/layout-preference.js';
import { createLiveQualityPreference, liveQualityKey } from '../../apps/camera/public/live-quality-preference.js';
import { boundedJson } from '../../shared/ui/react/bounded-json.mts';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { shortcutFetch } from './shortcut-request.mts';
import type { CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import {
  cameraInventoryPath,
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
export type Attempt = { id: string; group?: string; url: string; stream: CameraStream };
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
  fullscreen: RefObject<HTMLButtonElement | null>,
  viewer: RefObject<Viewer | undefined>,
  zoom: RefObject<Zoom | undefined>,
) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const host = stage.current,
      button = fullscreen.current;
    if (!host || !button) return;
    const lifetime = new AbortController();
    const controls = bindFullscreen(host, button, full => {
      zoom.current?.setMode(full ? 'fullscreen' : 'page');
      setExpanded(full);
    });
    bindPlaybackActivity(host, { signal: lifetime.signal });
    viewer.current = controls;
    return () => {
      lifetime.abort();
      viewer.current = undefined;
      void controls.close(false);
    };
  }, [stage, fullscreen, viewer, zoom]);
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
export function useSavedQuality(id: string, onChange: () => void) {
  const [preference] = useState(() => {
    try {
      return createLiveQualityPreference(localStorage);
    } catch {
      return createLiveQualityPreference(undefined);
    }
  });
  const [quality, setQuality] = useState<Quality>(() => asQuality(preference.valueFor(id)));
  const changed = useEffectEvent(onChange);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== liveQualityKey && event.key !== null) return;
      try {
        if (event.storageArea === localStorage && preference.sync(localStorage.getItem(liveQualityKey))) {
          setQuality(asQuality(preference.valueFor(id)));
          changed();
        }
      } catch {
        /* Browser storage is optional. */
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [id, preference]);
  return { quality, preference, setQuality };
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
  const loadCamera = useCallback(
    async (signal: AbortSignal) => {
      const payload = await request(gateway ? mount + cameraInventoryPath(id) : local, signal);
      return gateway ? projectCameraShortcut(id, payload) : decodeCameraShortcut(id, payload);
    },
    [id, local, mount, gateway],
  );
  const read = useCallback(
    (signal: AbortSignal) => {
      if (!visible) throw new Error('Camera shortcut hidden');
      return loadCamera(signal);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [loadCamera, visible, refresh],
  );
  return usePolling(read, 6000, 9000, id);
}

/** Whether the tile is seen. `onHide` runs when it leaves the screen, `onLeave` when it leaves the page. */
export function useOnScreen(layer: RefObject<HTMLDivElement | null>, onHide: () => void, onLeave: () => void) {
  const [visible, setVisible] = useState(false);
  const hidden = useEffectEvent(onHide);
  const left = useEffectEvent(onLeave);
  useEffect(() => {
    const node = layer.current;
    if (!node) return;
    let inView = false;
    const hide = () => {
      hidden();
      setVisible(false);
    };
    const update = () => {
      if (inView && !document.hidden) setVisible(true);
      else hide();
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
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', update);
    return () => {
      left();
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', update);
    };
  }, [layer]);
  return visible;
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
    failed: () => void;
  };
}) {
  const playback = startLiveSession<Player>({
    open: (visible, fail) =>
      createMsePlayer(Source, node, attempt.url, visible, fail, attempt.stream.mode === 'xiaomi'),
    visible: () => !document.hidden,
    failed() {
      report.failed();
    },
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
