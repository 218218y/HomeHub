// The camera of the robot in the drive window: opening it with the owner's code, and its photos.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CameraPhoto } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError } from '../api';
import type { CameraLink } from './cameraLink';

// Every photo stays in the account, so watching ends by itself.
const watchMs = 5 * 60_000;

const accessNotices = {
  open: undefined,
  codeNeeded: undefined,
  codeRefused: 'cameraCodeRefused',
  locked: 'cameraLocked',
  noCode: 'cameraNoCode',
  full: 'cameraFull',
} as const satisfies Record<string, TextKey | undefined>;

// The robot closes its camera about a minute after the code, also between photos.
const reopens: ReadonlySet<string> = new Set(['photoRefused', 'cameraClosed'] satisfies TextKey[]);

/** `moving`: the robot is driven by hand now. Photos wait until it stands. */
export function useRobotCamera({ link, moving, opened }: { link: CameraLink; moving: boolean; opened: () => void }) {
  // Closed: the camera cannot be opened here now, and the notice tells why.
  const [phase, setPhase] = useState<'opening' | 'code' | 'open' | 'closed'>('opening');
  const [notice, setNotice] = useState<TextKey>();
  const [triesLeft, setTriesLeft] = useState<number>();
  const [photo, setPhoto] = useState<CameraPhoto>();
  const [taking, setTaking] = useState(false);
  const [watching, setWatching] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const session = useRef('');
  // Only while the window is open: the robot asks for the code again about every minute.
  const code = useRef<string>(undefined);
  const movedSince = useRef(false);
  const page = useRef<AbortController>(undefined);
  const whenOpened = useRef(opened);
  whenOpened.current = opened;

  /** Asks the robot to open its camera. Tells whether it did. */
  const enter = useCallback(
    async (entered: string | undefined, signal: AbortSignal) => {
      const access = await link.open(entered, signal);
      if (signal.aborted) return false;
      const isOpen = access.state === 'open' && !!access.session;
      code.current = isOpen ? entered : undefined;
      session.current = access.session ?? '';
      setTriesLeft(access.triesLeft);
      setNotice(accessNotices[access.state]);
      setPhase(isOpen ? 'open' : access.state === 'codeNeeded' || access.state === 'codeRefused' ? 'code' : 'closed');
      return isOpen;
    },
    [link],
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
      const reason = error instanceof ApiError ? (error.message as TextKey) : 'unavailable';
      if (reason === 'cameraClosed') setPhase('code');
      setNotice(reason);
    } finally {
      if (!signal.aborted) setTaking(false);
    }
  }, [link, enter]);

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
        setPhase('closed');
        setNotice(error instanceof ApiError ? (error.message as TextKey) : 'unavailable');
      }
    },
    [enter, take],
  );

  useEffect(() => {
    const controller = new AbortController();
    page.current = controller;
    void open();
    return () => controller.abort();
  }, [open]);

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
  }, [watching]);

  return { phase, notice, triesLeft, photo, taking, watching, setWatching, outdated: outdated && !!photo, open, take };
}
