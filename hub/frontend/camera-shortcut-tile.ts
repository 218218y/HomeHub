// One camera on the home page: which stream it plays, and what its buttons may do now.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { cameraSteps } from '../../apps/camera/public/camera-steps.js';
import { playbackControlsDelay } from '../../apps/camera/public/playback-controls.js';
import { savedDualView } from '../../apps/camera/public/layout-preference.js';
import { type createCameraGroups } from './camera-shortcut-power.tsx';
import { type CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import {
  cameraMediaSource,
  canPlay,
  chooseStream,
  engineFor,
  explain,
  fault,
  openStream,
  request,
  stillAllowed,
  useCameraReading,
  useFullscreen,
  useHiddenPage,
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
import { useHeldPress } from './shortcut-reading.ts';
import {
  cameraMovePath,
  cameraQualityPath,
  cameraStreamPath,
  type CameraDirection,
} from './camera-shortcut-contract.mts';

/** What a button of the tile asks for. */
type Press =
  { kind: 'play' } | { kind: 'archive' } | { kind: 'talk' } | { kind: 'record' } | { kind: 'quality'; value: Quality };

/** The movement of a camera, which lasts over many renders. Each of its steps is judged by the newest of them. */
function useMovement(
  send: (direction: CameraDirection) => Promise<boolean>,
  { attempt, kept }: { attempt: Attempt | undefined; kept: boolean },
) {
  const [moving, setMoving] = useState(false);
  const latest = useRef(send);
  useEffect(() => {
    latest.current = send;
  });
  const [steps] = useState(() => cameraSteps<CameraDirection>(direction => latest.current(direction), setMoving));
  useEffect(() => steps.stop, [steps, attempt]);
  // A press that waits for the first answer may have been let go meanwhile, so that it is a single step.
  const [, hold] = useHeldPress(kept, (direction: CameraDirection) => {
    steps.press(direction);
    steps.release();
  });
  return { moving, move: kept ? hold : steps.press, stopMove: steps.release };
}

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
  const archive = useRef<
    { id: string; group: string; release: () => void; resume: boolean; sound: boolean } | undefined
  >(undefined);
  const [restore, setRestore] = useState<Pick<Attempt, 'id' | 'group' | 'sound'>>();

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

  const { placed, visible } = useOnScreen(
    layer,
    () => {
      closeArchive(true);
      void viewer.current?.close(false);
      suspend();
    },
    () => closeArchive(false),
  );

  /** Closes the stream, which opens again as soon as the tile is seen. */
  function suspend() {
    if (attempt) setRestore({ id: attempt.id, group: attempt.group, sound });
    session.current?.dispose();
    setActionStatus('');
    setAttempt(undefined);
    setStatus('');
  }
  const lostWhileHidden = useHiddenPage({ placed, visible, layout, session, suspend });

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
  const selected = attempt?.stream.mode ?? engineFor(camera, layout);
  const current = observation.freshness === 'current' && camera?.freshness === 'current';
  // While the page is seen again the tile looks as it did, and a press waits for the first answer.
  const shownCurrent = observation.shown === 'current' && camera?.freshness === 'current';
  const kept = observation.kept && shownCurrent;
  const ready = canPlay(camera, selected);
  const active = !!attempt && stillAllowed(camera, attempt) && placed && lastRole.current === control;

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
      (!placed ||
        !camera?.recordings ||
        camera.power !== 'allowed' ||
        camera.id !== archive.current.id ||
        group !== archive.current.group ||
        lastRole.current !== control)
    )
      closeArchive(false);
  }, [camera, control, group, placed]);

  useEffect(() => {
    setPlaying(false);
    setBlocked(false);
    setSound(attempt?.sound ?? false);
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
          if (lostWhileHidden()) return;
          setStatus(fault);
          setAttempt(undefined);
        },
      },
    });
  }, [attempt, active, lostWhileHidden]);

  function preferredProfile(value: Quality) {
    if (value !== 'auto') return value;
    return (layer.current?.clientWidth ?? 0) * Math.min(2, window.devicePixelRatio || 1) <= 520 ? 'low' : 'high';
  }

  function play() {
    setRestore(undefined);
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

  function startPlayback(heard = false) {
    if (!visible || !current || !camera || !ready || groups.blocked(group)) return;
    const stream = chooseStream(camera, {
      mode: selected,
      tab,
      control,
      dual: savedDualView(layout),
      quality: preferredProfile(quality),
    });
    const url = gateway
      ? mount + cameraStreamPath(camera, stream)
      : cameraStreamPath(camera, stream, local + '/stream');
    setAttempt({ id: camera.id, group: camera.group, url, stream, sound: heard });
  }

  useEffect(() => {
    if (!restore || !visible || !current || powerBlocked) return;
    setRestore(undefined);
    if (camera?.id === restore.id && group === restore.group) startPlayback(restore.sound);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Runs once for a restored choice, with the values of that render.
  }, [restore, visible, current, powerBlocked, camera, group]);

  async function openArchive() {
    if (!camera?.recordings || !group || camera.power !== 'allowed' || !current || !visible || archive.current) return;
    const release = groups.claim(group);
    if (!release) return;
    const selection = { id: camera.id, group, release, resume: !!attempt, sound };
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
    if (resume && selection.resume) setRestore({ id: selection.id, group: selection.group, sound: selection.sound });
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
    setActionStatus('');
    if (action.kind === 'quality') {
      setBusy(true);
      setQualityFailed(false);
    }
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
        if (action.kind === 'quality') setBusy(false);
      }
    }
  }

  const movement = useMovement(direction => send({ kind: 'step', direction }), { attempt, kept });

  function changeQuality(value: Quality) {
    if (!control || !current || !camera?.qualities || pending.current || (attempt && !playing)) return;
    setQuality(value);
    preference.setCamera(id, value);
    if (attempt) void send({ kind: 'quality', quality: preferredProfile(value) });
  }

  const [, hold] = useHeldPress(kept, (action: Press) => {
    if (action.kind === 'play') play();
    else if (action.kind === 'archive') void openArchive();
    else if (action.kind === 'talk') media.current?.talk();
    else if (action.kind === 'record') void media.current?.record();
    else changeQuality(action.value);
  });
  function press(action: Press) {
    // Nothing has to be known to stop the picture.
    if (action.kind === 'play' && attempt) play();
    else hold(action);
  }

  const explanation = explain(camera, {
    loading: observation.shown === 'loading',
    current: shownCurrent,
    ready,
    playing,
    status,
  });
  const pause = !!attempt && !blocked;
  const source =
    active && playing && attempt?.stream.owner && session.current
      ? { player: session.current.player, owner: attempt.stream.owner, direct: attempt.stream.mode === 'xiaomi' }
      : undefined;
  // The button keeps its place while a command is sent or the picture waits, and only its choices wait with them.
  const showQuality = control && !!camera?.qualities && selected === 'xiaomi';
  const qualityWaits = !shownCurrent || busy || movement.moving || (!!attempt && !playing);
  const inArchive = archiveOpen && !!camera;

  return {
    ...movement,
    actionStatus,
    attempt,
    busy,
    camera,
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
    kept,
    layer,
    local,
    media,
    mount,
    pause,
    playing,
    powerBlocked,
    press,
    quality,
    qualityFailed,
    qualityWaits,
    ready,
    requestedQuality,
    resolution,
    selected,
    session,
    setAttempt,
    setSound,
    setStatus,
    shownCurrent,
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
