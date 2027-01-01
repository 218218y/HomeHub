// One camera on the home page: its picture, and what its buttons may do now.
import { useCameraCommands } from './camera-shortcut-commands.ts';
import { useAngles, useMovement } from './camera-shortcut-movement.ts';
import { useCameraPicture, type CameraOptions } from './camera-shortcut-picture.ts';
import { useCardReview } from './camera-shortcut-review.ts';
import { explain, type Quality } from './camera-shortcut-stream.ts';
import { useHeldPress } from './shortcut-reading.ts';

/** What a button of the tile asks for. */
type Press =
  { kind: 'play' } | { kind: 'archive' } | { kind: 'talk' } | { kind: 'record' } | { kind: 'quality'; value: Quality };

export function useCameraTile(options: CameraOptions) {
  const { gateway, control, groups } = options;
  const { comeback, pending, play, profile, setQuality, active, blocked, ...picture } = useCameraPicture(
    options,
    leaving => {
      if (leaving) review.close();
      else review.leaveScreen();
    },
  );
  const { attempt, camera, current, expanded, kept, local, media, mount, playing, quality, ready, screen } = picture;
  const { selected, session, setSound, shownCurrent, sound, stage, status, tab, viewer, visible } = picture;
  const service = gateway ? mount : local;
  const { send, ...commands } = useCameraCommands({
    camera,
    control,
    current,
    gateway,
    local,
    mount,
    tab,
    quality,
    pending,
    session,
    attempt,
    active,
    playing,
  });

  const { stopMove, ...movement } = useMovement(direction => send({ kind: 'step', direction }), { attempt, kept });
  const source =
    active && playing && attempt?.stream.owner && session.current
      ? { player: session.current.player, owner: attempt.stream.owner, direct: attempt.stream.mode === 'xiaomi' }
      : undefined;
  const angles = useAngles({
    id: camera?.id,
    service,
    allowed: current && control && camera?.move === true && source?.direct === true,
    source,
  });
  const review = useCardReview({
    camera,
    groups,
    gateway,
    control,
    service,
    current,
    visible,
    expanded,
    playing,
    wanted: !!attempt || comeback.waiting,
    sound,
    setSound(heard) {
      setSound(heard);
      comeback.heard(heard);
    },
    cancelMove() {
      stopMove();
      angles.cancel();
      if (pending.current?.kind === 'step') pending.current.abort.abort();
    },
    stage,
    screen,
    viewer,
    media,
  });

  function changeQuality(value: Quality) {
    if (!control || !current || !camera?.qualities || pending.current || (attempt && !playing)) return;
    setQuality(value);
    if (attempt) void send({ kind: 'quality', quality: profile(value) });
  }

  const [, hold] = useHeldPress(kept, (action: Press) => {
    if (action.kind === 'play') play();
    else if (action.kind === 'archive') review.toggleTimeline();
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
    loading: picture.loading,
    current: shownCurrent,
    ready,
    playing,
    status,
  });
  const pause = !!attempt && !blocked;
  // The button keeps its place while a command is sent or the picture waits, and only its choices wait with them.
  const showQuality = control && !!camera?.qualities && selected === 'xiaomi';
  const qualityWaits = !shownCurrent || commands.busy || movement.moving || (!!attempt && !playing);

  return {
    ...picture,
    ...movement,
    ...commands,
    angles,
    control,
    explanation,
    gateway,
    groups,
    pause,
    press,
    qualityWaits,
    review,
    showQuality,
    source,
  };
}
export type CameraTile = ReturnType<typeof useCameraTile>;
