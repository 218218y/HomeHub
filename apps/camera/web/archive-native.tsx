// The trial of watching a recording in VLC, on the computer that runs the local part of it.
import { useRef } from 'react';
import type { NativeActions, NativeView } from '../public/archive-native.js';

export function NativePlayer({ view, actions }: { view: NativeView; actions: NativeActions | undefined }) {
  const { offered, opening, session, recoverable, closing, message } = view;
  // The code opens the player of this computer. It stays in the field and is read only when it is used.
  const code = useRef<HTMLInputElement>(null);
  return (
    <details className="archive-native-option" hidden={!offered}>
      <summary>נגן מקומי של VLC · ניסיוני</summary>
      <label>
        קוד צימוד{' '}
        <input
          ref={code}
          className="archive-native-pair"
          type="password"
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
        />
      </label>
      <button
        type="button"
        className="button archive-native-open"
        disabled={opening || session}
        onClick={() => void actions?.open(code.current?.value ?? '')}
      >
        פתח ב־VLC מקומי
      </button>
      <button
        type="button"
        className="button archive-native-return"
        hidden={!session}
        disabled={closing}
        onClick={() => void actions?.back()}
      >
        חזור לנגן הדפדפן
      </button>
      <button
        type="button"
        className="button archive-native-recover"
        hidden={!recoverable}
        disabled={closing}
        onClick={() => void actions?.recover()}
      >
        נסה בדפדפן ליד נקודת העצירה
      </button>
      <p className="archive-native-status" role="status">
        {message}
      </p>
    </details>
  );
}
