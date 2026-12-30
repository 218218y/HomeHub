import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, RefreshCw } from 'lucide-react';
import type { Language, TextKey } from '../../../../packages/i18n';
import { timeFormat } from '../robot/timeFormats';
import { cameraLink } from './cameraLink';
import { useRobotCamera } from './useRobotCamera';

type Texts = { t: (key: TextKey) => string; lang: Language };

/** What the robot sees, beside the map of the drive window. */
export function CameraPanel({
  scopedPath,
  csrf,
  moving,
  backToDriving,
  t,
  lang,
}: Texts & {
  scopedPath: (path: string) => string;
  csrf: string;
  moving: boolean;
  /** Gives the arrow keys back to the robot. */
  backToDriving: () => void;
}) {
  const link = useMemo(() => cameraLink(scopedPath, csrf), [scopedPath, csrf]);
  const camera = useRobotCamera({ link, moving, opened: backToDriving });
  const { phase, notice, photo, taking, watching } = camera;
  const status = taking
    ? t('photoTaking')
    : watching && moving
      ? t('cameraWaits')
      : camera.outdated
        ? t('cameraMoved')
        : undefined;
  return (
    <section className="robot-camera" aria-label={t('robotCamera')}>
      <div className="robot-camera-view" data-outdated={camera.outdated}>
        {photo ? (
          <img src={link.picture(photo.id)} alt={t('cameraPhoto')} />
        ) : phase === 'code' ? (
          <CodeForm t={t} open={code => void camera.open(code)} />
        ) : (
          <p role="status">
            {phase === 'opening' ? t('cameraOpening') : phase === 'open' && taking ? t('photoTaking') : null}
          </p>
        )}
        {photo && <PhotoAge takenAt={photo.takenAt} lang={lang} />}
      </div>
      {photo && phase === 'code' && <CodeForm t={t} open={code => void camera.open(code)} />}
      {notice && (
        <p className="robot-camera-notice" role={notice === 'cameraWatchEnded' ? 'status' : 'alert'}>
          {t(notice)}
          {notice === 'cameraCodeRefused' &&
            typeof camera.triesLeft === 'number' &&
            ' ' + t('cameraTriesLeft').replace('{count}', String(camera.triesLeft))}
        </p>
      )}
      {phase === 'closed' && (
        <button type="button" className="secondary-button" onClick={() => void camera.open()}>
          <RefreshCw size={15} aria-hidden="true" />
          {t('retry')}
        </button>
      )}
      {phase === 'open' && (
        <div className="robot-camera-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={taking || moving || watching}
            onClick={event => {
              void camera.take();
              if (event.detail) backToDriving();
            }}
          >
            <Camera size={16} aria-hidden="true" />
            {t('takePhoto')}
          </button>
          <button
            type="button"
            className="secondary-button"
            aria-pressed={watching}
            title={t('cameraWatchHint')}
            onClick={event => {
              camera.setWatching(!watching);
              if (event.detail) backToDriving();
            }}
          >
            <RefreshCw size={16} aria-hidden="true" />
            {t('cameraWatch')}
          </button>
          {photo && status && <span role="status">{status}</span>}
        </div>
      )}
    </section>
  );
}

function CodeForm({ t, open }: { t: Texts['t']; open: (code: string) => void }) {
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  return (
    <form
      className="robot-camera-code"
      onSubmit={event => {
        event.preventDefault();
        setCode('');
        open(code);
      }}
    >
      <label>
        {t('cameraCode')}
        {/* A password field would make the browser offer to keep the code. */}
        <input
          ref={input}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          dir="ltr"
          pattern="[0-9]{4}"
          maxLength={4}
          required
          value={code}
          onChange={event => setCode(event.target.value.replace(/[^0-9]/g, ''))}
        />
      </label>
      <button type="submit" className="primary-button" disabled={code.length !== 4}>
        {t('cameraUnlock')}
      </button>
      <p>{t('cameraCodeHint')}</p>
    </form>
  );
}

function PhotoAge({ takenAt, lang }: { takenAt: number; lang: Language }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [takenAt]);
  const seconds = Math.max(0, Math.round((now - takenAt) / 1000));
  const age = new Intl.RelativeTimeFormat(lang === 'he' ? 'he-IL' : 'en-GB');
  return (
    <time dateTime={new Date(takenAt).toISOString()}>
      {seconds < 60 ? age.format(-seconds, 'second') : timeFormat(lang, true).format(takenAt)}
    </time>
  );
}
