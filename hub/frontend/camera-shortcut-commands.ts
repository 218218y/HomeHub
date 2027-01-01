// The commands that go to a camera beside its picture: a step of its motor, and the quality of the picture.
import { useEffect, useState, type RefObject } from 'react';
import { playbackControlsDelay } from '../../apps/camera/public/playback-controls.js';
import { cameraMovePath, cameraQualityPath, type CameraShortcut } from './camera-shortcut-contract.mts';
import { request, type Attempt, type Control, type OpenStream, type Quality } from './camera-shortcut-stream.ts';

/** The command that is on its way. There is one at a time. */
export type Pending = { kind: Control['kind']; abort: AbortController };

export function useCameraCommands({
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
}: {
  camera: CameraShortcut | null | undefined;
  control: boolean;
  current: boolean;
  gateway: boolean;
  local: string;
  mount: string;
  tab: string;
  /** The chosen quality. What was said of the last one is over when another is chosen. */
  quality: Quality;
  pending: RefObject<Pending | undefined>;
  session: RefObject<OpenStream | undefined>;
  attempt: Attempt | undefined;
  active: boolean;
  playing: boolean;
}) {
  const [actionStatus, setActionStatus] = useState('');
  const [qualityFailed, setQualityFailed] = useState(false);
  const [requestedQuality, setRequested] = useState<'low' | 'high'>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setActionStatus('');
    setBusy(false);
    setQualityFailed(false);
    setRequested(attempt?.stream.quality);
  }, [attempt, active]);

  useEffect(() => setActionStatus(''), [quality]);

  useEffect(() => {
    const operation = pending.current;
    if (operation && (!current || !control || (operation.kind === 'step' ? !camera?.move : !camera?.qualities))) {
      operation.abort.abort();
    }
  }, [pending, current, control, camera?.move, camera?.qualities]);

  useEffect(() => {
    if (!actionStatus || busy) return;
    const dismiss = setTimeout(() => setActionStatus(''), playbackControlsDelay * 2);
    return () => clearTimeout(dismiss);
  }, [actionStatus, busy]);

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
        if (action.kind === 'quality') setRequested(action.quality);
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

  return { send, actionStatus, busy, qualityFailed, requestedQuality };
}
