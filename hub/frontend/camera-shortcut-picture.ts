// The picture of one camera on the home page: which stream it plays, when it gives way, and when it returns.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { savedDualView } from '../../apps/camera/public/layout-preference.js';
import type { Pending } from './camera-shortcut-commands.ts';
import { cameraStreamPath } from './camera-shortcut-contract.mts';
import { useCameraGroup, type CameraGroups } from './camera-shortcut-groups.ts';
import { type CameraShortcutMediaControls } from './camera-shortcut-media.tsx';
import { useReturningPicture } from './camera-shortcut-return.ts';
import {
  cameraMediaSource,
  canPlay,
  chooseStream,
  engineFor,
  openStream,
  stillAllowed,
  useCameraReading,
  useFullscreen,
  useHiddenPage,
  useOnScreen,
  useSavedLayout,
  useSavedQuality,
  type Attempt,
  type OpenStream,
  type Viewer,
  type Zoom,
} from './camera-shortcut-stream.ts';

const inRecording = 'המצלמה מציגה הקלטה. השידור יחזור אחריה.';

export type CameraOptions = { id: string; gateway: boolean; control: boolean; groups: CameraGroups };

/** @param onHide The tile is not seen now, or it is leaving the page. */
export function useCameraPicture({ id, gateway, control, groups }: CameraOptions, onHide: (leaving: boolean) => void) {
  const mount = '/apps/camera';
  const local = '/api/v1/shortcuts/camera/' + id;
  const layer = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const fullscreen = useRef<HTMLButtonElement>(null);
  const viewer = useRef<Viewer | undefined>(undefined);
  const zoom = useRef<Zoom | undefined>(undefined);
  const lastRole = useRef(control);
  const session = useRef<OpenStream | undefined>(undefined);
  const media = useRef<CameraShortcutMediaControls | undefined>(undefined);
  const pending = useRef<Pending | undefined>(undefined);
  const [tab] = useState(() => crypto.randomUUID());
  const [attempt, setAttempt] = useState<Attempt>();
  const layout = useSavedLayout(gateway);
  const { quality, profile, setQuality } = useSavedQuality(id, layer);
  const [playing, setPlaying] = useState(false);
  const [sound, setSound] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [status, setStatus] = useState('');
  const [resolution, setResolution] = useState('');
  const [refresh, setRefresh] = useState(0);

  const expanded = useFullscreen(stage, screen, fullscreen, viewer, zoom);

  const roleChanged = useEffectEvent(() => {
    comeback.forget();
    pending.current?.abort.abort();
    setAttempt(undefined);
  });
  useEffect(() => {
    if (lastRole.current === control) return;
    lastRole.current = control;
    roleChanged();
  }, [control]);

  const { placed, visible } = useOnScreen(layer, leaving => {
    onHide(leaving);
    void viewer.current?.close(false);
    suspend();
  });

  /** Closes the stream, which opens again as soon as the tile is seen. */
  function suspend() {
    comeback.keep(attempt, sound);
    session.current?.dispose();
    setAttempt(undefined);
    setStatus('');
  }
  const lostWhileHidden = useHiddenPage({ placed, visible, layout, session, suspend });

  const observation = useCameraReading({ id, gateway, local, mount, visible, refresh });
  const camera = observation.value;
  const group = camera?.group;
  const powerBlocked = useCameraGroup(groups, group, {
    stop(resume) {
      const returns = resume && comeback.keep(attempt, sound);
      if (!resume) comeback.forget();
      session.current?.dispose();
      setAttempt(undefined);
      setStatus(returns ? inRecording : '');
    },
    refresh: () => setRefresh(value => value + 1),
  });
  const lost = useEffectEvent((...of: Parameters<typeof comeback.lost>) => comeback.lost(...of));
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
    void viewer.current?.close();
  }, [attempt, active]);

  useEffect(() => {
    setPlaying(false);
    setBlocked(false);
    setSound(attempt?.sound ?? false);
    setResolution('');
    if (!attempt || !active || !layer.current || !screen.current) return;
    const Source = cameraMediaSource();
    if (!Source) return;
    setStatus('מתחבר…');
    return openStream({
      Source,
      attempt,
      node: layer.current,
      surface: screen.current,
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
        failed(reason) {
          if (lostWhileHidden()) return;
          setStatus(lost(attempt, reason, session.current?.player.video.muted === false));
          setAttempt(undefined);
        },
      },
    });
  }, [attempt, active, lostWhileHidden]);

  function play() {
    comeback.forget();
    if (blocked && active && session.current) {
      setBlocked(false);
      session.current.resume();
      return;
    }
    if (attempt) {
      setStatus('');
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
      quality: profile(quality),
    });
    const url = gateway
      ? mount + cameraStreamPath(camera, stream)
      : cameraStreamPath(camera, stream, local + '/stream');
    setAttempt({ id: camera.id, group: camera.group, url, stream, sound: heard });
  }

  const comeback = useReturningPicture({
    may: visible && current && ready && !powerBlocked,
    playing: playing ? attempt : undefined,
    start(next) {
      if (camera?.id === next.id && group === next.group) startPlayback(next.sound);
    },
  });

  function toggleSound() {
    const player = session.current?.player;
    if (!player || !active || !playing) return;
    const muted = !player.video.muted;
    player.video.muted = muted;
    setSound(!muted);
    if (!muted) player.resume();
  }

  return {
    active,
    attempt,
    blocked,
    camera,
    comeback,
    current,
    expanded,
    fullscreen,
    group,
    kept,
    layer,
    loading: observation.shown === 'loading',
    local,
    media,
    mount,
    pending,
    play,
    playing,
    powerBlocked,
    profile,
    quality,
    ready,
    resolution,
    screen,
    selected,
    session,
    setAttempt,
    setQuality,
    setSound,
    setStatus,
    shownCurrent,
    sound,
    stage,
    status,
    tab,
    toggleSound,
    viewer,
    visible,
  };
}
