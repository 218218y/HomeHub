// Where the louvres of an air conditioner send the air: still in one of five directions, or sweeping.
import { Hint } from '../../../shared/ui/react/Hint';
import { horizontalSwing, verticalSwing } from './api';

const directions = [0, 1, 2, 3, 4];

/** The air that leaves the unit in one of five directions: a stream when it stands still, a wedge when it sweeps. */
function Stream({ axis, direction, sweep }: { axis: 'vertical' | 'horizontal'; direction: number; sweep: boolean }) {
  // Seen from the side the unit hangs at the left and blows between level and down; seen from above it blows ahead.
  const [x, y, angle] = axis === 'vertical' ? [5, 5, 6 + direction * 19] : [14, 5, 140 - direction * 25];
  const end = (degrees: number, length: number) => {
    const radians = (degrees * Math.PI) / 180;
    return `${(x + Math.cos(radians) * length).toFixed(1)} ${(y + Math.sin(radians) * length).toFixed(1)}`;
  };
  return (
    <svg viewBox="0 0 28 28" aria-hidden="true">
      <path className="stream-unit" d={axis === 'vertical' ? 'M5 2V8' : 'M9 5H19'} />
      {sweep ? (
        <path
          className="stream-wedge"
          d={`M${end(angle - 13, 5)}L${end(angle - 13, 20)}A20 20 0 0 1 ${end(angle + 13, 20)}L${end(angle + 13, 5)}Z`}
        />
      ) : (
        <path d={`M${end(angle, 7)}L${end(angle, 21)}`} />
      )}
    </svg>
  );
}

export function SwingPicker({
  axis,
  selected,
  disabled,
  change,
}: {
  axis: 'vertical' | 'horizontal';
  selected: number;
  disabled: boolean;
  change: (value: number) => void;
}) {
  const labels = axis === 'vertical' ? verticalSwing : horizontalSwing;
  const known = labels[selected] !== undefined;
  const sweep = known && selected >= 7;
  const still = known && selected >= 2 && !sweep;
  // Still directions are 2 to 6. The partial sweeps of the vertical louvres are the same five places, from 7.
  const place = sweep ? selected - 7 : still ? selected - 2 : 2;
  const modes = [
    { label: 'ברירת מחדל', value: 0, chosen: selected === 0, hint: 'היחידה קובעת בעצמה את כיוון התריס.' },
    { label: 'סריקה מלאה', value: 1, chosen: selected === 1, hint: 'התריס נע הלוך וחזור מקצה לקצה.' },
    { label: 'זווית קבועה', value: place + 2, chosen: still, hint: 'התריס עומד בזווית אחת, שבוחרים מתחת.' },
    ...(axis === 'vertical'
      ? [
          {
            label: 'סריקה חלקית',
            value: place + 7,
            chosen: sweep,
            hint: 'התריס נע הלוך וחזור רק בתחום קטן, שבוחרים מתחת.',
          },
        ]
      : []),
  ];
  const first = sweep ? 7 : 2;
  const choose = (value: number) => {
    if (selected !== value) change(value);
  };
  return (
    <fieldset className="control-group swing-picker" disabled={disabled} data-sweeping={selected === 1}>
      <legend>{axis === 'vertical' ? 'תריס אנכי' : 'תריס אופקי'}</legend>
      <div className="swing-modes">
        {modes.map(({ label, value, chosen, hint }) => (
          <Hint key={label} text={hint}>
            {described => (
              <button type="button" {...described} aria-pressed={chosen} onClick={() => choose(value)}>
                {label}
              </button>
            )}
          </Hint>
        ))}
      </div>
      <div className="swing-steps" role="group" aria-label={sweep ? 'טווח סריקה' : 'זווית התריס'} dir="ltr">
        {directions.map(direction => {
          const value = first + direction;
          return (
            <button
              type="button"
              key={direction}
              aria-pressed={selected === value}
              title={labels[value]}
              aria-label={labels[value]}
              onClick={() => choose(value)}
            >
              <Stream axis={axis} direction={direction} sweep={sweep} />
            </button>
          );
        })}
      </div>
      <div className="swing-labels" dir="ltr">
        <span>{axis === 'vertical' ? 'למעלה' : 'שמאל'}</span>
        <b dir="auto">{(still || sweep) && labels[selected]}</b>
        <span>{axis === 'vertical' ? 'למטה' : 'ימין'}</span>
      </div>
    </fieldset>
  );
}
