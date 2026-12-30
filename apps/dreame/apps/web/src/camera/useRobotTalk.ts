// Talking through the robot while its video is shown.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Language, TextKey } from '../../../../packages/i18n';
import {
  captureFailure,
  createMicrophone,
  encodeALaw,
  microphoneTexts,
} from '../../../../../../shared/ui/talk-microphone.js';
// The browser loads the capture by its address, so it stays a file of its own.
import capture from '../../../../../../shared/ui/talk-capture.js?url&no-inline';
import type { CameraLink } from './cameraLink';
import { speech, voiceShape } from './speech';
import { refusalText } from './useCameraAccess';

export const canTalk = () =>
  window.isSecureContext && Boolean(navigator.mediaDevices) && typeof AudioWorkletNode !== 'undefined';

type Talk = { state: 'closed' | 'opening' | 'open'; message: string; warning: boolean };
const closed: Talk = { state: 'closed', message: '', warning: false };

/** `session`: the video on the screen. A conversation ends with it. `listen` switches its sound on and back. */
export function useRobotTalk(options: {
  link: CameraLink;
  session: string | undefined;
  listen: (on: boolean) => void;
  lang: Language;
  t: (key: TextKey) => string;
}) {
  const { link, session } = options;
  const [talk, setTalk] = useState(closed);
  const now = useRef(options);
  now.current = options;
  const end = useRef<(message?: string) => void>(undefined);

  const start = useCallback(async () => {
    if (!session) return;
    const { listen, lang, t } = now.current;
    const texts = microphoneTexts[lang];
    const life = new AbortController();
    let line: ReturnType<typeof speech> | undefined;
    let opening: AbortController | undefined;

    const report = () => {
      const notice = microphone.notice(Boolean(line));
      const state = line ? 'open' : 'opening';
      setTalk(before => {
        const message = notice ?? t(line ? 'talkOpen' : 'talkOpening');
        const same = before.state === state && before.message === message;
        return same ? before : { state, message, warning: notice !== undefined };
      });
    };
    const closeLine = () => {
      if (!line && !opening) return;
      opening?.abort();
      line?.close();
      line = opening = undefined;
      link.talkEnd(session).catch(() => undefined);
    };
    const stop = (message = '') => {
      if (life.signal.aborted) return;
      life.abort();
      microphone.close();
      closeLine();
      end.current = undefined;
      listen(false);
      setTalk({ ...closed, message, warning: Boolean(message) });
    };
    const openLine = async () => {
      if (line || opening) return;
      const mine = (opening = new AbortController());
      report();
      try {
        await link.talk(session, mine.signal);
      } catch (error) {
        if (!mine.signal.aborted) stop(t(refusalText(error)));
        return;
      }
      if (mine.signal.aborted) return;
      opening = undefined;
      line = speech(
        sound => link.speak(session, sound, life.signal),
        () => stop(t('talkLost')),
      );
      report();
    };
    const microphone = createMicrophone({
      shape: voiceShape,
      worklet: capture,
      signal: life.signal,
      texts,
      frame: (samples, _, age) => line?.push(encodeALaw(samples), age),
      changed: report,
      ready: () => void openLine(),
      lost: closeLine,
      failed: () => stop(t('talkLost')),
      ended: stop,
    });
    end.current = stop;
    setTalk({ state: 'opening', message: t('talkMicrophone'), warning: false });
    // The sound of the robot starts in the click, before the question about the microphone.
    listen(true);
    try {
      await microphone.open();
    } catch (error) {
      stop(captureFailure(error as Error, texts));
    }
  }, [link, session]);

  useEffect(() => () => end.current?.(), [start]);
  // A page that is left does not go on listening to the room.
  useEffect(() => {
    const leave = () => end.current?.();
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);

  const press = () => {
    if (end.current) end.current();
    else void start();
  };
  return { ...talk, press };
}
