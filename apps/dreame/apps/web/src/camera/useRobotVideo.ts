// The live video of the robot: starting it with the owner's code, and starting it again when it breaks off.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { CameraLink } from './cameraLink';
import { refusalText, useCameraAccess } from './useCameraAccess';
import { soundPlayer } from './soundPlayer';
import { canPlayVideo, playVideo } from './videoPlayer';

// A video that breaks off is started again so many times in a row.
const retries = 3;
const steadyMs = 20_000;
// A page that nobody sees lets the robot rest. A short look at another tab does not end the video.
const hiddenMs = 20_000;

const pause = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

export function useRobotVideo({
  link,
  code,
  opened,
}: {
  link: CameraLink;
  code: RefObject<string | undefined>;
  opened: () => void;
}) {
  const access = useCameraAccess(code);
  const { answered, close, setPhase, setNotice } = access;
  const canvas = useRef<HTMLCanvasElement>(null);
  // Drawn: there is a picture on the screen. Live: it is of now.
  const [drawn, setDrawn] = useState(false);
  const [live, setLive] = useState(false);
  /** The video on the screen, until it ends. */
  const [session, setSession] = useState<string>();
  const [soundState, setSoundState] = useState<'here' | 'unsupported'>();
  const [sound] = useState(() => soundPlayer(setSoundState));
  const run = useRef<AbortController>(undefined);
  const whenOpened = useRef(opened);
  whenOpened.current = opened;

  const stop = useCallback(() => {
    run.current?.abort();
    setLive(false);
    setSession(undefined);
  }, []);

  const start = useCallback(
    async (entered?: string) => {
      stop();
      const { signal } = (run.current = new AbortController());
      if (!canPlayVideo()) return close('videoUnsupported');
      setPhase('opening');
      setNotice(undefined);
      let watched = false;
      for (let failures = 0; !signal.aborted; await pause(1000 * failures)) {
        let since = Infinity;
        try {
          const sent = code.current ?? entered;
          const answer = await link.video(sent, signal);
          signal.throwIfAborted();
          const opened = answered(answer, sent);
          if (!opened) return;
          if (!watched) whenOpened.current();
          const target = canvas.current;
          if (!target) return;
          const reason = await playVideo(await link.pictures(opened, signal), target, {
            signal,
            sound,
            shown: () => {
              since = Math.min(since, performance.now());
              watched = true;
              setDrawn(true);
              setLive(true);
              setSession(opened);
            },
            late: late => setLive(!late && since < Infinity),
          });
          setLive(false);
          setSession(undefined);
          if (reason === 'replaced') return close('videoReplaced');
        } catch (error) {
          if (signal.aborted) return;
          setLive(false);
          setSession(undefined);
          // A video that never came does not come by asking again.
          if (!watched) return close(refusalText(error));
        }
        failures = performance.now() - since > steadyMs ? 1 : failures + 1;
        if (!watched || failures > retries) return close('videoLost');
      }
    },
    [answered, close, code, link, setNotice, setPhase, sound, stop],
  );

  const saveKey = useCallback(
    async (key: string) => {
      stop();
      const { signal } = (run.current = new AbortController());
      setPhase('opening');
      setNotice(undefined);
      try {
        const answer = await link.videoKey(key, signal);
        if (signal.aborted) return;
        answered(answer, undefined);
        if (answer.state === 'keySaved') void start();
      } catch (error) {
        if (!signal.aborted) close(refusalText(error));
      }
    },
    [answered, close, link, setNotice, setPhase, start, stop],
  );

  useEffect(() => {
    void start();
    return stop;
  }, [start, stop]);

  useEffect(() => {
    let timer: number | undefined;
    let rests = false;
    const change = () => {
      window.clearTimeout(timer);
      if (document.hidden)
        timer = window.setTimeout(() => {
          // Without a code there is no video that could rest.
          rests = code.current !== undefined;
          if (rests) stop();
        }, hiddenMs);
      else if (rests) {
        rests = false;
        void start();
      }
    };
    document.addEventListener('visibilitychange', change);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', change);
    };
  }, [code, start, stop]);

  return { ...access, canvas, drawn, live, session, sound, soundState, start, saveKey };
}
