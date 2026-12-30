// The camera of the robot in the drive window: opening it with the owner's code, and its photos.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { CameraPhoto } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError } from '../api';
import type { CameraLink } from './cameraLink';
import { refusalText, useCameraAccess } from './useCameraAccess';

// Every photo stays in the account, so watching ends by itself.
const watchMs = 5 * 60_000;

// The robot closes its camera about a minute after the code, also between photos.
const reopens: ReadonlySet<string> = new Set(['photoRefused', 'cameraClosed'] satisfies TextKey[]);

/** `moving`: the robot is driven by hand now. Photos wait until it stands. */
export function useRobotCamera({
  link,
  code,
  moving,
  opened,
}: {
  link: CameraLink;
  code: RefObject<string | undefined>;
  moving: boolean;
  opened: () => void;
}) {
  const access = useCameraAccess(code);
  const { phase, setPhase, setNotice, answered, close } = access;
  const [photo, setPhoto] = useState<CameraPhoto>();
  const [taking, setTaking] = useState(false);
  const [watching, setWatching] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const session = useRef('');
  const movedSince = useRef(false);
  const page = useRef<AbortController>(undefined);
  const whenOpened = useRef(opened);
  whenOpened.current = opened;

  /** Asks the robot to open its camera. Tells whether it did. */
  const enter = useCallback(
    async (entered: string | undefined, signal: AbortSignal) => {
      const answer = await link.open(entered, signal);
      if (signal.aborted) return false;
      session.current = answered(answer, entered) ?? '';
      return session.current !== '';
    },
    [link, answered],
  );

  const take = useCallback(async () => {
    const signal = page.current?.signal;
    if (!signal) return;
    const request = () => {
      movedSince.current = false;
      return link.photo(session.current, signal);
    };
    setTaking(true);
    setNotice(undefined);
    try {
      let taken: CameraPhoto;
      try {
        taken = await request();
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ApiError && reopens.has(error.message))) throw error;
        if (!(await enter(code.current, signal))) {
          setWatching(false);
          return setNotice(told => told ?? 'cameraClosed');
        }
        taken = await request();
      }
      if (signal.aborted) return;
      setPhoto(taken);
      setOutdated(movedSince.current);
    } catch (error) {
      if (signal.aborted) return;
      setWatching(false);
      const reason = refusalText(error);
      if (reason === 'cameraClosed') setPhase('code');
      setNotice(reason);
    } finally {
      if (!signal.aborted) setTaking(false);
    }
  }, [link, enter, code, setNotice, setPhase]);

  const open = useCallback(
    async (entered?: string) => {
      const signal = page.current?.signal;
      if (!signal) return;
      setPhase('opening');
      setNotice(undefined);
      try {
        if (!(await enter(entered, signal))) return;
        whenOpened.current();
        void take();
      } catch (error) {
        if (signal.aborted) return;
        close(refusalText(error));
      }
    },
    [enter, take, close, setNotice, setPhase],
  );

  useEffect(() => {
    const controller = new AbortController();
    page.current = controller;
    void open(code.current);
    return () => controller.abort();
  }, [open, code]);

  useEffect(() => {
    if (!moving) return;
    movedSince.current = true;
    setOutdated(true);
  }, [moving]);

  useEffect(() => {
    if (watching && phase === 'open' && !taking && !moving) void take();
  }, [watching, phase, taking, moving, take]);

  useEffect(() => {
    if (!watching) return;
    const timer = window.setTimeout(() => {
      setWatching(false);
      setNotice('cameraWatchEnded');
    }, watchMs);
    const hide = () => {
      if (document.hidden) setWatching(false);
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [watching, setNotice]);

  return { ...access, photo, taking, watching, setWatching, outdated: outdated && !!photo, open, take };
}
