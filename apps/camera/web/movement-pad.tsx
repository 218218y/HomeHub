import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';

const directions = [
  ['up', 'up', 'הזזה למעלה', 'ArrowUp'],
  ['left', 'arrow', 'הזזה שמאלה', 'ArrowLeft'],
  ['right', 'right', 'הזזה ימינה', 'ArrowRight'],
  ['down', 'down', 'הזזה למטה', 'ArrowDown'],
] as const;
export type Direction = (typeof directions)[number][0];

/**
 * The four movement buttons of a camera, on its own page and on the home page.
 * `press` moves one step and `release` tells that the finger, the mouse or the key was let go: until then it is held.
 */
export function MovementPad({
  disabled,
  busy,
  status,
  press,
  release,
  children,
}: {
  disabled: boolean;
  busy: boolean;
  status: string;
  press: (direction: Direction) => void;
  release: () => void;
  /** What else moves the camera, beside the arrows. */
  children?: ReactNode;
}) {
  // What holds a button now: a pointer or a key. Only its own release ends the movement.
  const holder = useRef<number | string>(undefined);
  const latest = useRef(release);
  useEffect(() => {
    latest.current = release;
  });
  function hold(by: number | string, direction: Direction) {
    if (disabled) return;
    holder.current = by;
    press(direction);
  }
  function letGo(by: number | string) {
    if (holder.current !== by) return;
    holder.current = undefined;
    release();
  }
  // A picture that ended, a pad that left the page and a window that lost the keyboard get no release of their own.
  useEffect(() => {
    if (disabled) return;
    const end = () => {
      if (holder.current === undefined) return;
      holder.current = undefined;
      latest.current();
    };
    window.addEventListener('blur', end);
    return () => {
      window.removeEventListener('blur', end);
      end();
    };
  }, [disabled]);
  return (
    <div
      role="group"
      aria-label="כיוון המצלמה"
      className="ptz-controls tile-controls"
      data-no-reorder=""
      aria-busy={busy || undefined}
      onContextMenu={event => event.preventDefault()}
    >
      {children}
      <div
        className="ptz-arrows"
        dir="ltr"
        onKeyDown={event => {
          const direction = directions.find(([, , , key]) => key === event.key)?.[0];
          if (!direction) return;
          event.preventDefault();
          if (!event.repeat) hold(event.key, direction);
        }}
        onKeyUp={event => letGo(event.key)}
        onBlur={() => typeof holder.current === 'string' && letGo(holder.current)}
      >
        {directions.map(([direction, glyph, label]) => (
          <button
            key={direction}
            type="button"
            data-direction={direction}
            aria-label={label}
            title={label + ' · לחיצה ארוכה ממשיכה להזיז'}
            disabled={disabled}
            onPointerDown={event => {
              if (event.button || !event.isPrimary) return;
              // The release is heard also when the pointer has left the button.
              event.currentTarget.setPointerCapture(event.pointerId);
              hold(event.pointerId, direction);
            }}
            onPointerUp={event => letGo(event.pointerId)}
            onPointerCancel={event => letGo(event.pointerId)}
            onLostPointerCapture={event => letGo(event.pointerId)}
            onClick={event => {
              // Enter, Space and assistive tools click without a pointer.
              if (event.detail) return;
              press(direction);
              release();
            }}
          >
            <Icon name={glyph} />
          </button>
        ))}
      </div>
      <span className="ptz-status" role="status">
        {status}
      </span>
    </div>
  );
}
