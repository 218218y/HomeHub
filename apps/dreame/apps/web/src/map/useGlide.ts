import { useEffect, useRef, useState } from 'react';
import type { Pose } from '../../../../packages/api-contracts';

// The robot reports every few seconds. The marker takes about a second to the new place, so it is never far behind.
const longestMs = 1200;
// It does not drive two metres between two reports. Whatever moves further was carried, or the map changed.
const farthest = 2000;

/** Where the marker is drawn on its way from one reported pose to the next. `scope` names the map. */
export function useGlide(pose: Pose, scope: string): Pose {
  const { x, y, angle } = pose;
  const [shown, setShown] = useState(pose);
  const drawn = useRef({ pose, scope, at: 0 });
  useEffect(() => {
    const { pose: from, scope: before, at } = drawn.current;
    const started = performance.now();
    const to = { x, y, angle };
    const draw = (next: Pose) => {
      drawn.current = { pose: next, scope, at: started };
      setShown(next);
    };
    const jumps =
      before !== scope ||
      Math.hypot(x - from.x, y - from.y) > farthest ||
      matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (jumps) return draw(to);
    const turn = ((((angle - from.angle) % 360) + 540) % 360) - 180;
    const takes = Math.min(longestMs, started - at);
    let frame = 0;
    const step = (now: number) => {
      const part = takes > 0 ? Math.min(1, Math.max(0, now - started) / takes) : 1;
      draw(
        part === 1
          ? to
          : { x: from.x + (x - from.x) * part, y: from.y + (y - from.y) * part, angle: from.angle + turn * part },
      );
      if (part < 1) frame = requestAnimationFrame(step);
    };
    step(started);
    return () => cancelAnimationFrame(frame);
  }, [x, y, angle, scope]);
  return shown;
}
