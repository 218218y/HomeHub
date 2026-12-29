import { useCallback, useEffect, useRef, useState } from 'react';
import type { Point, Receipt } from '../../../../packages/api-contracts';
import type { DriveTarget } from '../MapView';
import type { DriveLink } from './driveLink';

export type Destination = { mapId: string; revision: string; point: Point };
export type NavigationState =
  'ready' | 'navigationSending' | 'navigationAccepted' | 'navigationUnknown' | 'navigationStopping';

const arrivalMs = 120_000;

/**
 * A drive to one point of the map: choosing the point, sending the robot, and learning that it
 * arrived. From the request until a confirmed arrival or stop, nothing else may move the robot.
 */
export function useNavigation({
  link,
  targetMap,
  allowed,
  watching,
  navigate,
  stopNavigation,
  canStop,
  arrivedAt,
}: {
  link: DriveLink;
  targetMap?: { id: string; revision: string };
  /** Nothing else of the window moves the robot or waits for it. */
  allowed: boolean;
  /** The window is open and the engine can tell that the robot arrived. */
  watching: boolean;
  navigate: (target: Destination) => Promise<Receipt | undefined>;
  stopNavigation: () => Promise<Receipt | undefined>;
  canStop: boolean;
  arrivedAt: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const [destination, setDestination] = useState<Destination>();
  const [invalid, setInvalid] = useState(false);
  const [state, setState] = useState<NavigationState>('ready');
  const [command, setCommand] = useState<string>();
  const [arrived, setArrived] = useState(false);
  const now = useRef<NavigationState>('ready');
  // The number of the request in progress. An answer to an earlier one changes nothing.
  const request = useRef(0);
  const stopFailed = useRef(false);
  const latest = useRef(arrivedAt);
  latest.current = arrivedAt;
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

  useEffect(() => {
    if (!watching || !command || state !== 'navigationAccepted') return;
    const controller = new AbortController();
    const sequence = request.current;
    const outdated = () => controller.signal.aborted || sequence !== request.current;
    let next: number;
    const deadline = performance.now() + arrivalMs;
    const check = async () => {
      if (outdated()) return;
      if (performance.now() >= deadline) {
        move('navigationUnknown');
        return;
      }
      if (!document.hidden) {
        try {
          const result = await link.arrival(command, controller.signal);
          if (outdated()) return;
          if (result.state === 'arrived') {
            ++request.current;
            move('ready');
            setCommand(undefined);
            setDestination(undefined);
            setInvalid(false);
            setArrived(true);
            latest.current();
            return;
          }
        } catch {
          /* The manual Stop and the interlock remain available. */
        }
      }
      if (!controller.signal.aborted) next = window.setTimeout(() => void check(), 1500);
    };
    void check();
    return () => {
      controller.abort();
      window.clearTimeout(next);
    };
  }, [watching, command, state, link, move]);

  async function send() {
    if (!canPick || !target || !picking || now.current !== 'ready') return;
    const sequence = ++request.current;
    stopFailed.current = false;
    setArrived(false);
    setCommand(undefined);
    move('navigationSending');
    setPicking(false);
    const receipt = await navigate(target).catch(() => undefined);
    if (sequence !== request.current) return;
    const accepted = receipt?.status === 'accepted' || receipt?.status === 'verified';
    if (accepted) setCommand(receipt.id);
    move(accepted ? 'navigationAccepted' : 'navigationUnknown');
  }
  /** Whether the robot confirmed that it stopped. */
  async function stop() {
    if (!canStop || now.current === 'ready' || now.current === 'navigationStopping') return false;
    const sequence = ++request.current;
    stopFailed.current = false;
    setCommand(undefined);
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
    arrived,
    canPick,
    picking,
    target,
    invalid,
    selection,
    clear,
    forgetArrival: useCallback(() => setArrived(false), []),
    stopPicking: useCallback(() => setPicking(false), []),
    togglePicking() {
      setPicking(value => !value);
      setDestination(undefined);
      setInvalid(false);
    },
    send,
    stop,
    /** The engine still follows a drive that this window did not send, or lost. */
    doubt: useCallback(() => move('navigationUnknown'), [move]),
    recovered() {
      ++request.current;
      stopFailed.current = false;
      move('ready');
      setDestination(undefined);
    },
  };
}
