// What the pictures and the live video of the robot's camera have in common on the screen.
import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import type { useCameraAccess } from './useCameraAccess';

type T = (key: TextKey) => string;

/** Why the camera is not open, and another try. */
export function CameraNotice({
  camera: { phase, notice, triesLeft },
  retry,
  t,
}: {
  camera: Pick<ReturnType<typeof useCameraAccess>, 'phase' | 'notice' | 'triesLeft'>;
  retry: () => void;
  t: T;
}) {
  return (
    <>
      {notice && (
        <p className="robot-camera-notice" role={notice === 'cameraWatchEnded' ? 'status' : 'alert'}>
          {t(notice)}
          {notice === 'cameraCodeRefused' &&
            triesLeft !== undefined &&
            ' ' + t('cameraTriesLeft').replace('{count}', String(triesLeft))}
        </p>
      )}
      {phase === 'closed' && (
        <button type="button" className="secondary-button" onClick={retry}>
          <RefreshCw size={15} aria-hidden="true" />
          {t('retry')}
        </button>
      )}
    </>
  );
}

function EntryForm(props: {
  label: string;
  hint: string;
  action: string;
  className?: string;
  /** What the field keeps of the text that was entered. */
  keep: (text: string) => string;
  complete: (text: string) => boolean;
  numeric?: boolean;
  submit: (text: string) => void;
}) {
  const { label, hint, action, keep, complete, numeric, submit } = props;
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  return (
    <form
      className={props.className ? `robot-camera-form ${props.className}` : 'robot-camera-form'}
      onSubmit={event => {
        event.preventDefault();
        setText('');
        submit(text);
      }}
    >
      <label>
        {label}
        {/* A password field would make the browser offer to keep what was entered. */}
        <input
          ref={input}
          type="text"
          inputMode={numeric ? 'numeric' : undefined}
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          required
          value={text}
          onChange={event => setText(keep(event.target.value))}
        />
      </label>
      <button type="submit" className="primary-button" disabled={!complete(text)}>
        {action}
      </button>
      <p>{hint}</p>
    </form>
  );
}

export function CodeForm({ t, open }: { t: T; open: (code: string) => void }) {
  return (
    <EntryForm
      className="robot-camera-code"
      label={t('cameraCode')}
      hint={t('cameraCodeHint')}
      action={t('cameraUnlock')}
      keep={text => text.replace(/[^0-9]/g, '').slice(0, 4)}
      complete={text => text.length === 4}
      numeric
      submit={open}
    />
  );
}

export function KeyForm({ t, save }: { t: T; save: (key: string) => void }) {
  return (
    <EntryForm
      label={t('videoKey')}
      hint={t('videoKeyHint')}
      action={t('videoKeySave')}
      keep={text => text.trim()}
      complete={text => /^[0-9a-z]+:[0-9a-z]+$/i.test(text)}
      submit={save}
    />
  );
}
