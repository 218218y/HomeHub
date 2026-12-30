// Opening the camera of the robot: what the robot answers to its code, and what the person is told.
import { useCallback, useState, type RefObject } from 'react';
import type { CameraAccess } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError } from '../api';

/** `closed`: the camera cannot be opened here now, and the notice tells why. */
export type CameraPhase = 'opening' | 'code' | 'key' | 'open' | 'closed';

const answers: Record<CameraAccess['state'], readonly [CameraPhase, TextKey?]> = {
  open: ['open'],
  codeNeeded: ['code'],
  codeRefused: ['code', 'cameraCodeRefused'],
  locked: ['closed', 'cameraLocked'],
  noCode: ['closed', 'cameraNoCode'],
  full: ['closed', 'cameraFull'],
  keyNeeded: ['key'],
  keyRefused: ['key', 'videoKeyRefused'],
  keySaved: ['opening'],
};

export const refusalText = (error: unknown): TextKey =>
  error instanceof ApiError ? (error.message as TextKey) : 'unavailable';

/** `code`: what the person entered, for as long as the window of the camera is open. */
export function useCameraAccess(code: RefObject<string | undefined>) {
  const [phase, setPhase] = useState<CameraPhase>('opening');
  const [notice, setNotice] = useState<TextKey>();
  const [triesLeft, setTriesLeft] = useState<number>();

  /** Takes an answer to `entered`. The session, when the camera is open. */
  const answered = useCallback(
    (access: CameraAccess, entered: string | undefined) => {
      const [next, text] = answers[access.state];
      // A code that the robot did not take is not sent again.
      if (next === 'code' || next === 'closed') code.current = undefined;
      else if (entered) code.current = entered;
      setTriesLeft(access.triesLeft);
      setNotice(text);
      setPhase(next);
      return access.session;
    },
    [code],
  );
  const close = useCallback((text: TextKey) => {
    setPhase('closed');
    setNotice(text);
  }, []);
  return { phase, setPhase, notice, setNotice, triesLeft, answered, close };
}
