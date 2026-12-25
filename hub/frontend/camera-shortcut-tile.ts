// One camera on the home page: which stream it plays, and what its buttons may do now.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { playbackControlsDelay } from '../../apps/camera/public/playback-controls.js';
import { savedDualView, savedLiveEngine } from '../../apps/camera/public/layout-preference.js';
import { type createCameraGroups } from './camera-shortcut-power.tsx';
import { type CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import {
  cameraMediaSource,
  explain,
  fault,
  openStream,
  request,
  useCameraReading,
  useFullscreen,
  useOnScreen,
  useSavedLayout,
  useSavedQuality,
  type Attempt,
  type Control,
  type OpenStream,
  type Quality,
  type Viewer,
  type Zoom,
} from './camera-shortcut-stream.ts';
import {
  cameraMovePath,
  cameraQualityPath,
  cameraStreamAllowed,
  cameraStreamPath,
  type CameraStream,
} from './camera-shortcut-contract.mts';

export function useCameraTile({
  id,
  gateway,
  control,
  groups,
}: {
  id: string;
  gateway: boolean;
  control: boolean;
  groups: ReturnType<typeof createCameraGroups>;
}) {
  const mount = '/apps/camera';
  const local = '/api/v1/shortcuts/camera/' + id;
  const layer = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const fullscreen = useRef<HTMLButtonElement>(null);
  const viewer = useRef<Viewer | undefined>(undefined);
  const zoom = useRef<Zoom | undefined>(undefined);
  const lastRole = useRef(control);
  const session = useRef<OpenStream | undefined>(undefined);
  const media = useRef<CameraShortcutMediaControls | undefined>(undefined);
  const pending = useRef<{ kind: Control['kind']; abort: AbortController } | undefined>(undefined);
  const [tab] = useState(() => crypto.randomUUID());
  const [attempt, setAttempt] = useState<Attempt>();
  const layout = useSavedLayout(gateway);
  const [actionStatus, setActionStatus] = useState('');
  const { quality, preference, setQuality } = useSavedQuality(id, () => setActionStatus(''));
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

  const expanded = useFullscreen(stage, fullscreen, viewer, zoom);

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

  const visible = useOnScreen(
    layer,
    () => {
      closeArchive(false);
      setRestore(undefined);
      session.current?.dispose();
      void viewer.current?.close(false);
      setActionStatus('');
      setAttempt(undefined);
      setStatus('');
    },
    () => closeArchive(false),
  );

  const observation = useCameraReading({ id, gateway, local, mount, visible, refresh });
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
    return openStream({
      Source,
      attempt,
      node: layer.current,
      surface: stage.current,
      viewer,
      zoom,
      media,
      pending,
      session,
      report: {
        playing: setPlaying,
        blocked: setBlocked,
        sound: setSound,
        status: setStatus,
        resolution: setResolution,
        failed() {
          setStatus(fault);
          setAttempt(undefined);
        },
      },
    });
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

  const explanation = explain(camera, {
    loading: observation.freshness === 'loading',
    current,
    ready,
    playing,
    status,
  });
  const pause = !!attempt && !blocked;
  const source =
    active && playing && attempt?.stream.owner && session.current
      ? { player: session.current.player, owner: attempt.stream.owner, direct: attempt.stream.mode === 'xiaomi' }
      : undefined;
  const showQuality =
    control && !!camera?.qualities && selected === 'xiaomi' && current && !busy && (!attempt || playing);
  const inArchive = archiveOpen && !!camera;

  return {
    actionStatus,
    attempt,
    busy,
    camera,
    changeQuality,
    closeArchive,
    control,
    current,
    expanded,
    explanation,
    fullscreen,
    gateway,
    group,
    groups,
    inArchive,
    layer,
    local,
    media,
    mount,
    openArchive,
    pause,
    play,
    playing,
    powerBlocked,
    quality,
    qualityFailed,
    ready,
    requestedQuality,
    resolution,
    selected,
    send,
    session,
    setAttempt,
    setSound,
    setStatus,
    showQuality,
    sound,
    source,
    stage,
    status,
    tab,
    toggleSound,
    viewer,
    visible,
  };
}
export type CameraTile = ReturnType<typeof useCameraTile>;
