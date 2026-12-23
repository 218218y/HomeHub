import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { AppArtwork } from './home-grid.tsx';
import { createMsePlayer } from '../../apps/camera/public/mse-player.js';
import { startLiveSession } from '../../apps/camera/public/live-session.js';
import { attachZoom } from '../../apps/camera/public/video-zoom.js';
import { bindFullscreen } from '../../apps/camera/public/fullscreen.js';
import { bindPlaybackActivity, playbackControlsDelay } from '../../apps/camera/public/playback-controls.js';
import { LiveQualityControls } from '../../apps/camera/web/live-quality.tsx';
import { layoutKey, parseLayout, savedDualView, savedLiveEngine } from '../../apps/camera/public/layout-preference.js';
import { createLiveQualityPreference, liveQualityKey } from '../../apps/camera/public/live-quality-preference.js';
import { boundedJson } from '../../shared/ui/react/bounded-json.mts';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { CameraShortcutPower, type createCameraGroups } from './camera-shortcut-power.tsx';
import { CameraShortcutMedia, type CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import { CameraShortcutArchive } from './camera-shortcut-archive.tsx';
import {
  cameraInventoryPath,
  cameraMovePath,
  cameraQualityPath,
  cameraStreamAllowed,
  cameraStreamPath,
  decodeCameraShortcut,
  projectCameraShortcut,
  type CameraDirection,
  type CameraStream,
} from './camera-shortcut-contract.mts';

export const cameraMediaSource = () =>
  (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;

const moves: readonly [CameraDirection, string][] = [
  ['left', 'הזזה שמאלה'],
  ['up', 'הזזה למעלה'],
  ['down', 'הזזה למטה'],
  ['right', 'הזזה ימינה'],
];
const arrow: Partial<Record<string, CameraDirection>> = {
  ArrowLeft: 'left',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowRight: 'right',
};
const fault = 'השידור הופסק. אפשר לנסות להתחבר שוב.';
const waiting = 'ממתין לווידאו…';
type Attempt = { id: string; group?: string; url: string; stream: CameraStream };
type Quality = 'auto' | 'low' | 'high';
const asQuality = (value: unknown): Quality => (value === 'low' || value === 'high' ? value : 'auto');
type Control = { kind: 'step'; direction: CameraDirection } | { kind: 'quality'; quality: Exclude<Quality, 'auto'> };
type Player = ReturnType<typeof createMsePlayer>;

function readLayout(gateway: boolean) {
  try {
    return gateway ? parseLayout(localStorage.getItem(layoutKey)) : null;
  } catch {
    return null;
  }
}

async function request(path: string, signal: AbortSignal, body?: object, action?: Control['kind']) {
  const response = await fetch(path, {
    signal,
    cache: 'no-store',
    redirect: 'error',
    method: body ? 'POST' : 'GET',
    headers: {
      'X-HomeHub-Client': 'shortcut',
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

export function CameraShortcutView({
  id,
  gateway,
  control,
  groups,
  fallback,
}: {
  id: string;
  gateway: boolean;
  control: boolean;
  groups: ReturnType<typeof createCameraGroups>;
  fallback: () => void;
}) {
  const mount = '/apps/camera';
  const local = '/api/v1/shortcuts/camera/' + id;
  const layer = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const fullscreen = useRef<HTMLButtonElement>(null);
  const viewer = useRef<ReturnType<typeof bindFullscreen> | undefined>(undefined);
  const zoom = useRef<ReturnType<typeof attachZoom> | undefined>(undefined);
  const lastRole = useRef(control);
  const [expanded, setExpanded] = useState(false);
  const session = useRef<{ player: Player; signal: AbortSignal; resume: () => void; dispose: () => void } | undefined>(
    undefined,
  );
  const media = useRef<CameraShortcutMediaControls | undefined>(undefined);
  const pending = useRef<{ kind: Control['kind']; abort: AbortController } | undefined>(undefined);
  const [tab] = useState(() => crypto.randomUUID());
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [layout, setLayout] = useState(() => readLayout(gateway));
  const [preference] = useState(() => {
    try {
      return createLiveQualityPreference(localStorage);
    } catch {
      return createLiveQualityPreference(undefined);
    }
  });
  const [quality, setQuality] = useState<Quality>(() => asQuality(preference.valueFor(id)));
  const [actionStatus, setActionStatus] = useState('');
  const [qualityFailed, setQualityFailed] = useState(false);
  const [requestedQuality, setRequestedQuality] = useState<'low' | 'high'>();
  const [playing, setPlaying] = useState(false);
  const [sound, setSound] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [resolution, setResolution] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const archive = useRef<{ id: string; group: string; release: () => void; resume: boolean } | undefined>(undefined);
  const [restore, setRestore] = useState<{ id: string; group: string }>();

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
  }, []);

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

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== liveQualityKey && event.key !== null) return;
      try {
        if (event.storageArea === localStorage && preference.sync(localStorage.getItem(liveQualityKey))) {
          setQuality(asQuality(preference.valueFor(id)));
          setActionStatus('');
        }
      } catch {
        /* Browser storage is optional. */
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [id, preference]);

  useEffect(() => {
    if (lastRole.current !== control) {
      lastRole.current = control;
      closeArchive(false);
      setRestore(undefined);
      pending.current?.abort.abort();
      setAttempt(undefined);
      setActionStatus('');
    }
  }, [control]);

  useEffect(() => {
    const node = layer.current;
    if (!node) return;
    let inView = false;
    const hide = () => {
      closeArchive(false);
      setRestore(undefined);
      session.current?.dispose();
      void viewer.current?.close(false);
      setActionStatus('');
      setAttempt(undefined);
      setStatus('');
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
      closeArchive(false);
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', update);
    };
  }, []);

  const loadCamera = useCallback(
    async (signal: AbortSignal) => {
      const payload = await request(gateway ? mount + cameraInventoryPath(id) : local, signal);
      return gateway ? projectCameraShortcut(id, payload) : decodeCameraShortcut(id, payload);
    },
    [id, local, gateway],
  );
  const read = useCallback(
    (signal: AbortSignal) => {
      if (!visible) throw new Error('Camera shortcut hidden');
      return loadCamera(signal);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [loadCamera, visible, refresh],
  );
  const observation = usePolling(read, 6000, 9000, id);
  const camera = observation.value;
  const group = camera?.group;
  const powerBlocked = useSyncExternalStore(groups.subscribe, () => groups.blocked(group));
  useEffect(
    () =>
      groups.register(
        stopped => {
          if (stopped !== group) return;
          session.current?.dispose();
          setAttempt(undefined);
          setStatus('');
        },
        refreshed => {
          if (refreshed === group) setRefresh(value => value + 1);
        },
      ),
    [groups, group],
  );
  const preferred = savedLiveEngine(layout);
  const nextEngine = preferred === 'go2rtc' && camera?.go2rtc ? 'go2rtc' : camera?.direct ? 'xiaomi' : 'go2rtc';
  const selected = attempt?.stream.mode ?? nextEngine;
  const current = observation.freshness === 'current' && camera?.freshness === 'current';
  const ready =
    !!camera &&
    camera.freshness === 'current' &&
    camera.power === 'allowed' &&
    (selected === 'xiaomi' ? camera.direct : camera.go2rtc);
  const active =
    !!attempt &&
    !!camera &&
    camera.id === attempt.id &&
    camera.group === attempt.group &&
    cameraStreamAllowed(camera, attempt.stream) &&
    visible &&
    lastRole.current === control;

  useEffect(() => {
    if (!attempt || active) return;
    setAttempt(undefined);
    setActionStatus('');
    void viewer.current?.close();
  }, [attempt, active]);

  useEffect(() => {
    const operation = pending.current;
    if (operation && (!current || !control || (operation.kind === 'step' ? !camera?.move : !camera?.qualities))) {
      operation.abort.abort();
    }
  }, [current, control, camera?.move, camera?.qualities]);

  useEffect(() => {
    if (!actionStatus || busy) return;
    const dismiss = setTimeout(() => setActionStatus(''), playbackControlsDelay * 2);
    return () => clearTimeout(dismiss);
  }, [actionStatus, busy]);

  useEffect(() => {
    if (
      archive.current &&
      (!visible ||
        !current ||
        !camera?.recordings ||
        camera.power !== 'allowed' ||
        camera.id !== archive.current.id ||
        group !== archive.current.group ||
        lastRole.current !== control)
    )
      closeArchive(false);
  }, [camera, control, current, group, visible]);

  useEffect(() => {
    setPlaying(false);
    setBlocked(false);
    setSound(false);
    setBusy(false);
    setQualityFailed(false);
    setRequestedQuality(attempt?.stream.quality);
    setResolution('');
    if (!attempt || !active || !layer.current || !stage.current) return;
    const Source = cameraMediaSource();
    if (!Source) return;
    setStatus('מתחבר…');
    setActionStatus('');
    const node = layer.current,
      surface = stage.current;
    const playback = startLiveSession<Player>({
      open: (visible, fail) =>
        createMsePlayer(Source, node, attempt.url, visible, fail, attempt.stream.mode === 'xiaomi'),
      visible: () => !document.hidden,
      failed() {
        setStatus(fault);
        setAttempt(undefined);
      },
      playing() {
        playback.setDeadline();
        setPlaying(true);
        setBlocked(false);
        setStatus('בשידור חי');
      },
      stalled() {
        setPlaying(false);
        setStatus(waiting);
        playback.setDeadline(8000, 'playbackStalled');
      },
      autoMuted: () => setSound(false),
      resized: video => {
        const { videoWidth, videoHeight } = video;
        setResolution(videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : '');
      },
      blocked() {
        playback.setDeadline();
        setBlocked(true);
        setStatus('לחצו לנגן כדי להתחיל צפייה');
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
  }, [attempt, active]);

  function preferredProfile(value: Quality) {
    if (value !== 'auto') return value;
    return (layer.current?.clientWidth ?? 0) * Math.min(2, window.devicePixelRatio || 1) <= 520 ? 'low' : 'high';
  }

  function play() {
    if (blocked && active && session.current) {
      setBlocked(false);
      session.current.resume();
      return;
    }
    if (attempt) {
      setStatus('');
      setActionStatus('');
      setAttempt(undefined);
      return;
    }
    startPlayback();
  }

  function startPlayback() {
    if (!visible || !current || !camera || !ready || groups.blocked(group)) return;
    const stream: CameraStream =
      selected === 'xiaomi'
        ? {
            mode: selected,
            tab,
            owner: crypto.randomUUID(),
            ...(camera.shared && savedDualView(layout) && { dual: true }),
            ...(camera.qualities && { quality: preferredProfile(quality) }),
          }
        : { mode: selected, tab, ...(control && camera.go2rtcRecording && { owner: crypto.randomUUID() }) };
    const url = gateway
      ? mount + cameraStreamPath(camera, stream)
      : cameraStreamPath(camera, stream, local + '/stream');
    setAttempt({ id: camera.id, group: camera.group, url, stream });
  }

  useEffect(() => {
    if (!restore || !current || powerBlocked) return;
    setRestore(undefined);
    if (camera?.id === restore.id && group === restore.group) startPlayback();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Runs once for a restored choice, with the values of that render.
  }, [restore, current, powerBlocked, camera, group]);

  async function openArchive() {
    if (!camera?.recordings || !group || camera.power !== 'allowed' || !current || !visible || archive.current) return;
    const release = groups.claim(group);
    if (!release) return;
    const selection = { id: camera.id, group, release, resume: !!attempt };
    archive.current = selection;
    const stopped = await media.current?.stopTalk();
    if (archive.current !== selection) return;
    if (stopped === false) {
      closeArchive(false);
      setActionStatus('לא התקבל אישור לסיום הדיבור. נסו שוב.');
      return;
    }
    await media.current?.stopRecording();
    if (archive.current !== selection) return;
    groups.stop(group);
    setArchiveOpen(true);
  }

  function closeArchive(resume: boolean) {
    const selection = archive.current;
    if (!selection) return;
    archive.current = undefined;
    setArchiveOpen(false);
    if (resume && selection.resume) setRestore({ id: selection.id, group: selection.group });
    selection.release();
  }

  function toggleSound() {
    const player = session.current?.player;
    if (!player || !active || !playing) return;
    const muted = !player.video.muted;
    player.video.muted = muted;
    setSound(!muted);
    if (!muted) player.resume();
  }

  async function send(action: Control) {
    const activePlayer = session.current;
    if (
      !current ||
      !control ||
      !camera ||
      !active ||
      !playing ||
      !attempt?.stream.owner ||
      camera.id !== attempt.id ||
      !activePlayer ||
      pending.current ||
      !(action.kind === 'step' ? camera.move : camera.qualities)
    )
      return false;
    const owner = attempt.stream.owner;
    const operation = { kind: action.kind, abort: new AbortController() };
    const signal = AbortSignal.any([activePlayer.signal, operation.abort.signal, AbortSignal.timeout(14000)]);
    pending.current = operation;
    setBusy(true);
    setActionStatus(action.kind === 'step' ? 'שולח פקודת תנועה…' : '');
    if (action.kind === 'quality') setQualityFailed(false);
    try {
      const path = action.kind === 'step' ? cameraMovePath(camera.id, owner) : cameraQualityPath(camera.id);
      const body =
        action.kind === 'step' ? { direction: action.direction } : { view: owner, tab, quality: action.quality };
      const localBody = { ...action, id: attempt.id, owner, ...(action.kind === 'quality' && { tab }) };
      const result = await request(gateway ? mount + path : local, signal, gateway ? body : localBody, action.kind);
      if (!result || typeof result !== 'object' || !('sent' in result) || result.sent !== true)
        throw new Error('Unverified Camera command');
      if (!signal.aborted && session.current === activePlayer) {
        setActionStatus('');
        if (action.kind === 'quality') setRequestedQuality(action.quality);
      }
      return session.current === activePlayer;
    } catch {
      if (!operation.abort.signal.aborted && session.current === activePlayer) {
        if (action.kind === 'step') setActionStatus('תוצאת פקודת התנועה אינה ידועה.');
        else setQualityFailed(true);
      } else if (session.current === activePlayer) setActionStatus('');
      return false;
    } finally {
      if (pending.current === operation) {
        pending.current = undefined;
        setBusy(false);
      }
    }
  }

  function changeQuality(value: Quality) {
    if (!control || !current || !camera?.qualities || pending.current || (attempt && !playing)) return;
    setQuality(value);
    preference.setCamera(id, value);
    if (attempt) void send({ kind: 'quality', quality: preferredProfile(value) });
  }

  const explanation = !camera
    ? observation.freshness === 'loading'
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
  const pause = !!attempt && !blocked;
  const source =
    active && playing && attempt?.stream.owner && session.current
      ? { player: session.current.player, owner: attempt.stream.owner, direct: attempt.stream.mode === 'xiaomi' }
      : undefined;
  const showQuality =
    control && !!camera?.qualities && selected === 'xiaomi' && current && !busy && (!attempt || playing);
  const inArchive = archiveOpen && !!camera;

  return (
    <section
      className="camera-card camera-shortcut"
      data-state={playing ? 'live' : 'idle'}
      aria-label={camera?.name ?? 'מצלמה'}
    >
      <div
        ref={stage}
        className="tile-screen camera-shortcut-stage"
        data-archive={inArchive}
        tabIndex={0}
        aria-label="תמונת המצלמה"
        onKeyDown={event => {
          if (event.target !== event.currentTarget || event.key !== 'Enter' || event.repeat) return;
          event.preventDefault();
          void viewer.current?.toggle();
        }}
        onDoubleClick={event => {
          if (
            !(event.target instanceof Element) ||
            event.target.closest('button, input, select, a, summary, [data-no-reorder]')
          )
            return;
          void viewer.current?.toggle();
        }}
      >
        <div className="tile-corners tile-controls" data-no-reorder="">
          <button
            ref={fullscreen}
            className="tile-button action-fullscreen"
            type="button"
            onClick={event => {
              if (event.detail <= 1) void viewer.current?.toggle();
            }}
            aria-label={expanded ? 'יציאה ממסך מלא' : 'מסך מלא'}
            title={expanded ? 'יציאה ממסך מלא' : 'מסך מלא'}
            aria-pressed={expanded}
          >
            <Icon name={expanded ? 'focus' : 'expand-diagonal'} />
          </button>
          {camera?.recordings && group && !inArchive && (
            <button
              className="tile-button action-fullscreen"
              type="button"
              aria-label="ארכיון"
              title="ארכיון"
              disabled={camera.power !== 'allowed' || !current || powerBlocked}
              onClick={() => void openArchive()}
            >
              <Icon name="sd-card" />
            </button>
          )}
        </div>
        {!playing && !inArchive && <AppArtwork art="camera" />}
        {camera && (
          <h3 className="tile-name camera-shortcut-name" dir="auto">
            {camera.name}
          </h3>
        )}
        {playing && (
          <span className="camera-shortcut-live-label" role="status">
            בשידור חי
          </span>
        )}
        <div ref={layer} className="video-layer camera-shortcut-video" aria-label={camera?.name ?? 'וידאו מהמצלמה'} />
        {inArchive && (
          <CameraShortcutArchive
            key={camera.id}
            camera={camera.id}
            direct={camera.direct}
            expanded={expanded}
            local={local}
            mount={mount}
            gateway={gateway}
            close={() => closeArchive(true)}
          />
        )}
        <div className="tile-quality" data-no-reorder="" hidden={inArchive || (!showQuality && !resolution)}>
          <LiveQualityControls
            value={quality}
            choose={changeQuality}
            quality={{
              dimensions: resolution,
              available: showQuality,
              requested: requestedQuality,
              failed: qualityFailed,
            }}
          />
        </div>
        <div className="playback" hidden={inArchive} data-no-reorder="">
          <button
            className="tile-button play-control camera-shortcut-play"
            type="button"
            aria-label={pause ? 'השהה' : 'נגן'}
            title={pause ? 'השהה' : 'נגן'}
            disabled={!attempt && (!ready || !current || !visible || powerBlocked)}
            onClick={event => {
              if (event.detail <= 1) play();
            }}
          >
            <Icon name={pause ? 'pause' : 'play'} />
          </button>
        </div>
        {control && camera?.move && attempt?.stream.mode === 'xiaomi' && !inArchive && (
          <div
            className="ptz-controls tile-controls"
            data-no-reorder=""
            dir="ltr"
            role="group"
            aria-label="כיוון המצלמה"
            onKeyDown={event => {
              const direction = arrow[event.key];
              if (!direction) return;
              event.preventDefault();
              if (!event.repeat) void send({ kind: 'step', direction });
            }}
          >
            <div className="ptz-arrows">
              {moves.map(([direction, label]) => (
                <button
                  key={direction}
                  type="button"
                  data-direction={direction}
                  disabled={!current || !playing || busy}
                  aria-label={label}
                  title={label}
                  onClick={event => {
                    if (event.detail <= 1) void send({ kind: 'step', direction });
                  }}
                >
                  <Icon name={direction === 'left' ? 'arrow' : direction} />
                </button>
              ))}
            </div>
            <p className="ptz-status" role="status">
              {actionStatus}
            </p>
          </div>
        )}
        <div className="tile-stack tile-controls" hidden={inArchive} data-no-reorder="">
          {playing && (
            <button
              className="tile-button"
              type="button"
              aria-pressed={sound}
              aria-label={sound ? 'השתק' : 'הפעל שמע'}
              title={sound ? 'השתק' : 'הפעל שמע'}
              onClick={event => {
                if (event.detail <= 1) toggleSound();
              }}
            >
              <Icon name={sound ? 'volume' : 'mute'} />
            </button>
          )}
          {control && camera?.powerControl && group && (
            <CameraShortcutPower
              key={camera.id + '/' + group}
              camera={{ id: camera.id, group, name: camera.name, off: camera.power === 'off' }}
              gateway={gateway}
              local={local}
              groups={groups}
              allowed={visible && current}
              blocked={powerBlocked}
            />
          )}
          {control && camera && (
            <CameraShortcutMedia
              key={camera.id}
              camera={camera.id}
              local={local}
              mount={mount}
              gateway={gateway}
              tab={tab}
              controls={media}
              allowed={current && visible}
              blocked={powerBlocked}
              source={source}
              talk={camera.talk && selected === 'xiaomi'}
              talkPCMA={camera.talkPCMA}
              recording={selected === 'xiaomi' ? camera.liveRecording : camera.go2rtcRecording}
              setSound={setSound}
              reconnect={() => {
                session.current?.dispose();
                setAttempt(undefined);
                setStatus(fault);
              }}
            />
          )}
        </div>
        {!inArchive && (
          <p className="camera-shortcut-status" role="status">
            {explanation || (!camera?.move ? actionStatus : '')}
          </p>
        )}
        {status === fault && !inArchive && (
          <button className="button camera-shortcut-compatibility" type="button" onClick={fallback}>
            תצוגת תאימות
          </button>
        )}
      </div>
    </section>
  );
}
