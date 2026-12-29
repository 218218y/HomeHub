import { useCallback, useEffect, useRef, useState } from 'react';
import type { Point, Receipt } from '../../../../packages/api-contracts';
import type { DriveTarget } from '../MapView';
import type { DriveLink } from './driveLink';

export type Destination = { mapId: string; revision: string; point: Point };
export type NavigationState =
  'ready' | 'navigationSending' | 'navigationAccepted' | 'navigationUnknown' | 'navigationStopping';

// Without an answer, the engine can still be sending the request for this long.
const requestMs = 25_000;

/**
 * A drive to one point of the map: choosing the point, sending the robot, and learning that it
 * stands again. The engine follows the robot and says when; until then, or until a confirmed stop,
 * nothing else may move it.
 */
export function useNavigation({
  link,
  targetMap,
  allowed,
  watching,
  navigate,
  stopNavigation,
  canStop,
  over,
}: {
  link: DriveLink;
  targetMap?: { id: string; revision: string };
  /** Nothing else of the window moves the robot or waits for it. */
  allowed: boolean;
  /** The engine answers. */
  watching: boolean;
  navigate: (target: Destination) => Promise<Receipt | undefined>;
  stopNavigation: () => Promise<Receipt | undefined>;
  canStop: boolean;
  /** The robot stands, and can be driven. */
  over: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [destination, setDestination] = useState<Destination>();
  const [invalid, setInvalid] = useState(false);
  const [state, setState] = useState<NavigationState>('ready');
  const [outcome, setOutcome] = useState<'arrived' | 'ended'>();
  const now = useRef<NavigationState>('ready');
  // The number of the request in progress. An answer to an earlier one changes nothing.
  const request = useRef(0);
  const stopFailed = useRef(false);
  const sentAt = useRef(-Infinity);
  const latest = useRef(over);
  latest.current = over;
  const move = useCallback((next: NavigationState) => {
    now.current = next;
    setState(next);
  }, []);
  const clear = useCallback(() => {
    setPicking(false);
    setDestination(undefined);
    setInvalid(false);
  }, []);

  const canPick = allowed && Boolean(targetMap) && state === 'ready';
  const target =
    destination && targetMap?.id === destination.mapId && targetMap?.revision === destination.revision
      ? destination
      : undefined;
  useEffect(clear, [clear, targetMap?.id, targetMap?.revision]);
  useEffect(() => {
    if (!canPick) setPicking(false);
  }, [canPick]);

  const following = state === 'navigationAccepted' || state === 'navigationUnknown';
  useEffect(() => {
    if (!watching || !following) return;
    const controller = new AbortController();
    const sequence = request.current;
    let next: number;
    const check = async () => {
      const value = await link.status(controller.signal).catch(() => undefined);
      if (controller.signal.aborted || sequence !== request.current) return;
      if (value?.navigationPending) {
        if (value.navigation === 'moving' && !stopFailed.current) move('navigationAccepted');
      } else if (value && (now.current === 'navigationAccepted' || performance.now() - sentAt.current > requestMs)) {
        ++request.current;
        stopFailed.current = false;
        move('ready');
        setDestination(undefined);
        setInvalid(false);
        setOutcome(value.navigation === 'arrived' ? 'arrived' : 'ended');
        latest.current();
        return;
      }
      next = window.setTimeout(() => void check(), 1000);
    };
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(next);
    };
  }, [watching, following, link, move]);

  async function send() {
    if (!canPick || !target || !picking || now.current !== 'ready') return;
    const sequence = ++request.current;
    stopFailed.current = false;
    setOutcome(undefined);
    move('navigationSending');
    setPicking(false);
    const receipt = await navigate(target).catch(() => undefined);
    if (sequence !== request.current) return;
    const accepted = receipt?.status === 'accepted' || receipt?.status === 'verified';
    sentAt.current = performance.now();
    move(accepted ? 'navigationAccepted' : 'navigationUnknown');
  }
  /** Whether the robot confirmed that it stopped. */
  async function stop() {
    if (!canStop || now.current === 'ready' || now.current === 'navigationStopping') return false;
    const sequence = ++request.current;
    stopFailed.current = false;
    move('navigationStopping');
    const receipt = await stopNavigation().catch(() => undefined);
    if (sequence !== request.current) return false;
    if (receipt?.status !== 'verified') {
      stopFailed.current = true;
      move('navigationUnknown');
      return false;
    }
    move('ready');
    setDestination(undefined);
    setInvalid(false);
    return true;
  }
  const selection: DriveTarget = {
    selecting: picking && canPick,
    point: target?.point,
    onPick: point => {
      if (!canPick || !picking || !targetMap) return;
      setInvalid(!point);
      setDestination(point ? { mapId: targetMap.id, revision: targetMap.revision, point } : undefined);
    },
  };
  return {
    state,
    /** The state now, also between two renders. */
    now,
    request,
    blocked: state !== 'ready',
    /** The last stop was not confirmed, so closing the window does not wait for another. */
    stopFailed,
    /** How the last drive to a point ended, until the robot is moved again. */
    outcome,
    canPick,
    picking,
    target,
    invalid,
    selection,
    clear,
    forgetOutcome: useCallback(() => setOutcome(undefined), []),
    stopPicking: useCallback(() => setPicking(false), []),
    togglePicking() {
      setPicking(value => !value);
      setDestination(undefined);
      setInvalid(false);
    },
    send,
    stop,
    /** The robot is on its way to a point, and this window did not send it there. */
    follow: useCallback((known: boolean) => move(known ? 'navigationAccepted' : 'navigationUnknown'), [move]),
    recovered() {
      ++request.current;
      stopFailed.current = false;
      move('ready');
      setDestination(undefined);
    },
  };
}
