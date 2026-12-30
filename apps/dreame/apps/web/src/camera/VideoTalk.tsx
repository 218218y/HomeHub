import type { MouseEvent } from 'react';
import { Mic } from 'lucide-react';
import type { Language, TextKey } from '../../../../packages/i18n';
import { Hint } from '../../../../../../shared/ui/react/Hint';
import type { CameraLink } from './cameraLink';
import type { useRobotVideo } from './useRobotVideo';
import { canTalk, useRobotTalk } from './useRobotTalk';

/** A conversation through the robot: one button opens the microphone here and the sound of the room there. */
export function VideoTalk({
  link,
  video: { session, sound, soundPlayable },
  backToDriving,
  lang,
  t,
}: {
  link: CameraLink;
  video: Pick<ReturnType<typeof useRobotVideo>, 'session' | 'sound' | 'soundPlayable'>;
  backToDriving: () => void;
  lang: Language;
  t: (key: TextKey) => string;
}) {
  const talk = useRobotTalk({ link, session, listen: sound.switchOn, lang, t });
  if (!canTalk()) return null;
  const deaf = talk.state === 'open' && !soundPlayable;
  const message = deaf ? t('soundUnsupported') : talk.message;
  const warning = deaf || talk.warning;
  return (
    <div className="robot-video-talk">
      {message && (
        <p role={warning ? 'alert' : 'status'} data-warning={warning || undefined}>
          {message}
        </p>
      )}
      <Hint text={t('talkHint')}>
        {described => (
          <button
            type="button"
            className="secondary-button"
            {...described}
            aria-pressed={talk.state !== 'closed'}
            aria-busy={talk.state === 'opening' || undefined}
            disabled={!session}
            onClick={(event: MouseEvent) => {
              talk.press();
              // A click with the mouse gives the arrows back to the robot; the keyboard stays where it is.
              if (event.detail) backToDriving();
            }}
          >
            <Mic size={16} aria-hidden="true" />
            {t(talk.state === 'closed' ? 'talkStart' : 'talkStop')}
          </button>
        )}
      </Hint>
    </div>
  );
}
