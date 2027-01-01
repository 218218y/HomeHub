// A picture that opens again by itself: when the tile is seen again, when the camera is free, and after it was lost.
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  engineRetryDelay,
  nativeRetryDelay,
  nativeStablePlaybackMs,
  recoverNative,
} from '../../apps/camera/public/live-policy.js';
import type { CameraStream } from './camera-shortcut-contract.mts';
import { fault, type Attempt } from './camera-shortcut-stream.ts';

type Mode = CameraStream['mode'];
type Return = Pick<Attempt, 'id' | 'group' | 'sound'> & {
  /** Not before this time. */
  at?: number;
};

/** Said after the first tries did not bring the picture back. */
export const interrupted = 'השידור נותק. המערכת תנסה להתחבר שוב.';
/** How long a picture plays before its next loss counts as the first. */
const stableMs = { xiaomi: nativeStablePlaybackMs, go2rtc: 8000 };

/** When a lost picture is opened again, by the rules of the camera page. Nothing: only a person can open it. */
export function reconnectDelay(mode: Mode, reason: string | undefined, retries: number) {
  // A format that the browser cannot play has only the compatibility view.
  if (mode === 'go2rtc') return reason === 'format' ? undefined : engineRetryDelay(retries);
  return recoverNative(reason, retries) === 'blocked' ? undefined : nativeRetryDelay(reason, retries);
}

/**
 * @param may The camera may be opened now.
 * @param playing The stream whose picture plays now.
 */
export function useReturningPicture({
  may,
  playing,
  start,
}: {
  may: boolean;
  playing: Attempt | undefined;
  start: (next: Return) => void;
}) {
  const [next, setNext] = useState<Return>();
  const retries = useRef(0);
  const open = useEffectEvent(start);
  useEffect(() => {
    if (!next || !may) return;
    const wait = (next.at ?? 0) - performance.now();
    const again = setTimeout(
      () => {
        setNext(undefined);
        open(next);
      },
      Math.max(0, wait),
    );
    return () => clearTimeout(again);
  }, [next, may]);
  useEffect(() => {
    if (!playing) return;
    const stable = setTimeout(() => (retries.current = 0), stableMs[playing.stream.mode]);
    return () => clearTimeout(stable);
  }, [playing]);
  return {
    waiting: next !== undefined,
    /** The picture returns as soon as it may. Without one that is open, a picture that already waits returns. */
    keep(open: Attempt | undefined, sound: boolean) {
      setNext(open ? { id: open.id, group: open.group, sound } : next && { ...next, at: undefined });
      return open !== undefined || next !== undefined;
    },
    /** The picture was lost. The result is what to say about it. */
    lost({ id, group, stream }: Attempt, reason: string | undefined, sound: boolean) {
      const wait = reconnectDelay(stream.mode, reason, retries.current);
      if (wait === undefined) return fault;
      setNext({ id, group, sound, at: performance.now() + wait });
      return retries.current++ < 2 ? 'מתחבר שוב…' : interrupted;
    },
    heard: (sound: boolean) => setNext(next => next && { ...next, sound }),
    forget() {
      setNext(undefined);
      retries.current = 0;
    },
  };
}
