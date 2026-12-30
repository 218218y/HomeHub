import { useEffect, useMemo, useState, type RefObject } from 'react';
import { Camera, RefreshCw } from 'lucide-react';
import type { Language, TextKey } from '../../../../packages/i18n';
import { timeFormat } from '../robot/timeFormats';
import { CameraNotice, CodeForm } from './CameraForms';
import { cameraLink } from './cameraLink';
import { useRobotCamera } from './useRobotCamera';

type Texts = { t: (key: TextKey) => string; lang: Language };

/** Photos of what the robot sees, beside the map of the drive window. */
export function CameraPanel({
  scopedPath,
  csrf,
  code,
  moving,
  backToDriving,
  t,
  lang,
}: Texts & {
  scopedPath: (path: string) => string;
  csrf: string;
  code: RefObject<string | undefined>;
  moving: boolean;
  /** Gives the arrow keys back to the robot. */
  backToDriving: () => void;
}) {
  const link = useMemo(() => cameraLink(scopedPath, csrf), [scopedPath, csrf]);
  const camera = useRobotCamera({ link, code, moving, opened: backToDriving });
  const { phase, photo, taking, watching } = camera;
  const status = taking
    ? t('photoTaking')
    : watching && moving
      ? t('cameraWaits')
      : camera.outdated
        ? t('cameraMoved')
        : undefined;
  return (
    <section className="robot-camera" aria-label={t('robotPhotos')}>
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
      <CameraNotice camera={camera} retry={() => void camera.open()} t={t} />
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
