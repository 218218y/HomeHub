import { useMemo, type RefObject } from 'react';
import type { Language, TextKey } from '../../../../packages/i18n';
import { CameraNotice, CodeForm, KeyForm } from './CameraForms';
import { cameraLink } from './cameraLink';
import { useRobotVideo } from './useRobotVideo';
import { VideoSound } from './VideoSound';

/** What the robot sees now. It fills the drive window, with the map and the arrows at its side. */
export function VideoPanel({
  scopedPath,
  csrf,
  code,
  backToDriving,
  lang,
  t,
}: {
  scopedPath: (path: string) => string;
  csrf: string;
  code: RefObject<string | undefined>;
  /** Gives the arrow keys back to the robot. */
  backToDriving: () => void;
  lang: Language;
  t: (key: TextKey) => string;
}) {
  const link = useMemo(() => cameraLink(scopedPath, csrf), [scopedPath, csrf]);
  const video = useRobotVideo({ link, code, opened: backToDriving });
  const { phase, drawn, live, canvas } = video;
  const asks = phase === 'code' || phase === 'key';
  return (
    <section className="robot-camera" aria-label={t('robotVideo')}>
      <div className="robot-camera-view" data-outdated={!live}>
        <canvas ref={canvas} hidden={!drawn || asks} role="img" aria-label={t('robotVideo')} />
        {phase === 'code' && <CodeForm t={t} open={entered => void video.start(entered)} />}
        {phase === 'key' && <KeyForm t={t} save={key => void video.saveKey(key)} />}
        {!live && !asks && phase !== 'closed' && (
          <p role="status">{t(drawn ? 'videoLate' : phase === 'open' ? 'videoStarting' : 'cameraOpening')}</p>
        )}
        {drawn && !asks && <VideoSound link={link} video={video} backToDriving={backToDriving} lang={lang} t={t} />}
      </div>
      <CameraNotice camera={video} retry={() => void video.start()} t={t} />
    </section>
  );
}
