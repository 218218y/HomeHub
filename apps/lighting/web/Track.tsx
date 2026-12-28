import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { valueAt } from './light.ts';

/**
 * A slider that is as thick as a finger. `change` shows a value that is still being chosen, `commit` takes the chosen
 * one, `cancel` forgets it. Under a mouse it says which value a press at that place gives.
 */
export function Track({
  label,
  name = label,
  look,
  unit,
  disabled,
  value,
  min,
  max,
  step = 1,
  change,
  commit,
  cancel,
}: {
  label: string;
  name?: string;
  look: 'level' | 'white' | 'hue' | 'saturation';
  unit: string;
  disabled: boolean;
  value: number | undefined;
  min: number;
  max: number;
  step?: number;
  change: (value: number) => void;
  commit: (value: number) => void;
  cancel: () => void;
}) {
  const moved = useRef<{ from: number | undefined; to: number }>(undefined);
  const [pointed, point] = useState<{ at: number; part: number; value: number }>();
  const thumb = look === 'level' ? 28 : 26;
  const known = value !== undefined;
  function finish() {
    const chosen = moved.current;
    moved.current = undefined;
    if (!chosen) return;
    if (chosen.to === chosen.from) cancel();
    else commit(chosen.to);
  }
  function follow(event: PointerEvent<HTMLInputElement>) {
    // A held slider already shows its value, and a finger has no place before it presses.
    if (event.pointerType !== 'mouse' || event.buttons) return point(undefined);
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const at = event.clientX - left;
    point({ at, part: at / width, value: valueAt(at, width, thumb, { min, max, step }) });
  }
  return (
    <label className="track" data-look={look} data-known={known}>
      <span className="track-head">
        {label}
        <output>{known ? value + unit : '—'}</output>
      </span>
      <span
        className="groove"
        dir="ltr"
        style={{ '--thumb': thumb + 'px', '--part': known ? (value - min) / (max - min) : 0 } as CSSProperties}
      >
        {look === 'level' && known && <span className="level" />}
        <input
          aria-label={name}
          aria-valuetext={known ? value + unit : 'לא ידוע'}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value ?? min}
          disabled={disabled}
          onChange={event => {
            const to = event.currentTarget.valueAsNumber;
            moved.current = { from: moved.current ? moved.current.from : value, to };
            change(to);
          }}
          onPointerMove={follow}
          onPointerDown={() => point(undefined)}
          onPointerLeave={() => point(undefined)}
          onPointerUp={finish}
          onPointerCancel={() => {
            moved.current = undefined;
            cancel();
          }}
          onKeyUp={finish}
          onBlur={finish}
        />
        {pointed && !disabled && (
          <span className="pointed" data-side={pointed.part > 0.7 ? 'before' : 'after'} style={{ left: pointed.at }}>
            <span aria-hidden="true">{pointed.value + unit}</span>
          </span>
        )}
      </span>
    </label>
  );
}
