// The buttons and the texts around a recording, on the camera pages and on the home page. The player holds what they
// show, and does what they ask.
import type { ReactNode } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { PlayerView } from '../public/recording-state.js';
import { usePopoverMenu } from './popover-menu.tsx';

type Part = { view: PlayerView; className?: string };

export function PlayButton({ view: { playing }, className, press }: Part & { press: () => void }) {
  return (
    <button type="button" className={className} aria-label={playing ? 'השהה' : 'נגן'} onClick={press}>
      <Icon name={playing ? 'pause' : 'play'} />
    </button>
  );
}

const silences = { fast: 'צפייה מהירה ללא שמע', blocked: 'הדפדפן חסם שמע אוטומטי — לחצו להפעלה' };

export function SoundButton({ view: { muted, silence }, className, press }: Part & { press: () => void }) {
  const reason = silence && silences[silence];
  return (
    <button
      type="button"
      className={className}
      title={reason}
      aria-label={reason ?? (muted ? 'הפעל שמע' : 'השתק')}
      aria-pressed={!muted}
      disabled={silence === 'fast'}
      onClick={press}
    >
      <Icon name={muted ? 'mute' : 'volume'} />
    </button>
  );
}

export function VolumeSlider({ view, className, change }: Part & { change: (level: number) => void }) {
  return (
    <input
      type="range"
      className={className}
      min="0"
      max="100"
      value={Math.round(view.volume * 100)}
      aria-label="עוצמת השמע בהקלטה"
      hidden={view.muted}
      onChange={event => change(Number(event.currentTarget.value) / 100)}
    />
  );
}

/** On the side of the button that has room for the menu. */
function besideSpeed(button: DOMRect, menu: { width: number; height: number }) {
  const right = button.right + 8;
  return {
    left: right + menu.width <= innerWidth - 8 ? right : button.left - menu.width - 8,
    top: button.top + (button.height - menu.height) / 2,
  };
}

/** Under a button of a toolbar, over the page and not over the buttons beside it. */
export function underToolbar(button: DOMRect, menu: { width: number; height: number }) {
  return { left: button.left + (button.width - menu.width) / 2, top: button.bottom + 6 };
}

const speeds = [0.5, 1, 4, 16];

export function SpeedMenu({
  view: { controls, speed, fast },
  className,
  label = 'מהירות צפייה',
  title = 'מהירות צפייה מבוקשת',
  place = besideSpeed,
  children,
  choose,
}: {
  view: Pick<PlayerView, 'controls' | 'speed' | 'fast'>;
  className?: string;
  label?: string;
  title?: string;
  place?: typeof besideSpeed;
  /** Before the speed on the button. */
  children?: ReactNode;
  choose: (rate: number) => void;
}) {
  const { id, trigger, menu, expanded, close } = usePopoverMenu(place, controls);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        title={title}
        aria-label={`${label} ${speed}×`}
        hidden={!controls}
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
      >
        {children}
        <bdi dir="ltr">{speed}×</bdi>
      </button>
      <div
        ref={menu}
        id={id}
        className="recording-speed-menu"
        popover="auto"
        role="group"
        aria-label="מהירויות צפייה"
        dir="ltr"
      >
        {speeds.map(rate => (
          <button
            key={rate}
            type="button"
            value={rate}
            aria-pressed={rate === speed}
            disabled={!fast && rate > 1}
            onClick={() => {
              close();
              choose(rate);
            }}
          >
            {rate}×
          </button>
        ))}
      </div>
    </>
  );
}

/** What the player says under the picture, and the button that continues after a stop. */
export function PlayerMessage({ view, className, recover }: Part & { recover: () => void }) {
  return (
    <>
      <p className={className} role="status">
        {view.message}
      </p>
      <button type="button" className="button archive-recovery" hidden={!view.recovery} onClick={recover}>
        {view.recovery}
      </button>
    </>
  );
}
