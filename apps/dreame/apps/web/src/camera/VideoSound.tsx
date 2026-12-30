import { useEffect, useState, type MouseEvent } from 'react';
import { Mic, Volume2, VolumeX } from 'lucide-react';
import type { Language, TextKey } from '../../../../packages/i18n';
import { Hint } from '../../../../../../shared/ui/react/Hint';
import type { CameraLink } from './cameraLink';
import type { useRobotVideo } from './useRobotVideo';
import { canTalk, useRobotTalk } from './useRobotTalk';

/** Hearing the room of the robot, and talking into it. */
export function VideoSound({
  link,
  video: { session, sound, soundState },
  backToDriving,
  lang,
  t,
}: {
  link: CameraLink;
  video: Pick<ReturnType<typeof useRobotVideo>, 'session' | 'sound' | 'soundState'>;
  backToDriving: () => void;
  lang: Language;
  t: (key: TextKey) => string;
}) {
  const [chosen, setChosen] = useState(false);
  const [talking, setTalking] = useState(false);
  // During a conversation the room is heard in any case.
  const listen = (on: boolean) => {
    sound.switchOn(on || chosen);
    setTalking(on);
  };
  const talk = useRobotTalk({ link, session, listen, lang, t });
  useEffect(() => () => sound.switchOn(false), [sound]);
  const heard = chosen || talking;
  const pressed = (act: () => void) => (event: MouseEvent) => {
    act();
    // A click with the mouse gives the arrows back to the robot; the keyboard stays where it is.
    if (event.detail) backToDriving();
  };
  const Speaker = heard ? Volume2 : VolumeX;
  return (
    <div className="robot-video-sound">
      {talk.message && (
        <p role={talk.warning ? 'alert' : 'status'} data-warning={talk.warning || undefined}>
          {talk.message}
        </p>
      )}
      <Hint text={t(soundState === 'unsupported' ? 'soundUnsupported' : soundState ? 'soundHint' : 'soundWaits')}>
        {described => (
          <button
            type="button"
            className="secondary-button"
            {...described}
            aria-pressed={heard}
            disabled={soundState !== 'here' || talking}
            onClick={pressed(() => {
              sound.switchOn(!chosen);
              setChosen(!chosen);
            })}
          >
            <Speaker size={16} aria-hidden="true" />
            {t('soundListen')}
          </button>
        )}
      </Hint>
      {canTalk() && (
        <Hint text={t('talkHint')}>
          {described => (
            <button
              type="button"
              className="secondary-button"
              {...described}
              aria-pressed={talk.state !== 'closed'}
              aria-busy={talk.state === 'opening' || undefined}
              disabled={!session}
              onClick={pressed(talk.press)}
            >
              <Mic size={16} aria-hidden="true" />
              {t(talk.state === 'closed' ? 'talkStart' : 'talkStop')}
            </button>
          )}
        </Hint>
      )}
    </div>
  );
}
