// Where a motor camera on the home page looks: its arrows, and the angles that were saved for it.
import { useEffect, useMemo, useRef, useState } from 'react';
import { cameraSteps } from '../../apps/camera/public/camera-steps.js';
import { cameraAngles, noAngles } from '../../apps/camera/public/live-angles.js';
import type { CameraDirection } from './camera-shortcut-contract.mts';
import type { Attempt, Player } from './camera-shortcut-stream.ts';
import { useHeldPress } from './shortcut-reading.ts';
import { shortcutFetch } from './shortcut-request.mts';

/** The movement of a camera, which lasts over many renders. Each of its steps is judged by the newest of them. */
export function useMovement(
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
  return { moving, move: kept ? hold : steps.press, releaseMove: steps.release, stopMove: steps.stop };
}

/** The saved angles, over the connection of the picture that plays now. Without a picture there is no way to the motor. */
export function useAngles({
  id = '',
  service,
  allowed,
  source,
}: {
  id: string | undefined;
  service: string;
  allowed: boolean;
  source: { player: Player; owner: string } | undefined;
}) {
  const [view, show] = useState(noAngles);
  const latest = useRef({ allowed, source });
  latest.current = { allowed, source };
  const { cancel, ...actions } = useMemo(() => {
    const camera = {
      id,
      get owner() {
        return latest.current.source?.owner ?? '';
      },
      get player() {
        return latest.current.source?.player;
      },
    };
    return cameraAngles(camera, () => latest.current.allowed && latest.current.source, show, {
      mount: service,
      request: shortcutFetch,
    });
  }, [id, service]);
  const player = source?.player;
  useEffect(() => cancel, [cancel, player]);
  return { view, actions, cancel };
}
