import { Icon } from '../../../shared/ui/react/Icon.tsx';

const directions = [
  ['up', 'up', 'הזזה למעלה', 'ArrowUp'],
  ['left', 'arrow', 'הזזה שמאלה', 'ArrowLeft'],
  ['right', 'right', 'הזזה ימינה', 'ArrowRight'],
  ['down', 'down', 'הזזה למטה', 'ArrowDown'],
] as const;
export type Direction = (typeof directions)[number][0];

/** The four movement buttons of a camera, on its own page and on the home page. */
export function MovementPad({
  disabled,
  busy,
  status,
  move,
}: {
  disabled: boolean;
  busy: boolean;
  status: string;
  move: (direction: Direction) => void;
}) {
  return (
    <div
      role="group"
      aria-label="כיוון המצלמה"
      className="ptz-controls tile-controls"
      data-no-reorder=""
      aria-busy={busy || undefined}
      onKeyDown={event => {
        const direction = directions.find(([, , , key]) => key === event.key)?.[0];
        if (!direction) return;
        event.preventDefault();
        if (!event.repeat) move(direction);
      }}
    >
      <div className="ptz-arrows" dir="ltr">
        {directions.map(([direction, glyph, label]) => (
          <button
            key={direction}
            type="button"
            data-direction={direction}
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={event => {
              if (event.detail <= 1) move(direction);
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
