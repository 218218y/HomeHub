import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Sign } from '../../../shared/ui/react/device-screens.tsx';

type RangeProps = {
  title: string;
  value?: number;
  min: number;
  max: number;
  unit?: string;
  disabled: boolean;
  commit: (value: number) => void;
  format?: (value: number) => string;
  unknown?: string;
};

// Observed in the supplied Xiaomi Home recording, in order from minimum to
// maximum. Both supported Purifier 4 MIoT profiles define levels 0..11.
// This is a display estimate, not a conversion between preset and RPM.
const roomCoverage = [
  [5, 9],
  [7, 13],
  [11, 19],
  [13, 22],
  [17, 28],
  [19, 33],
  [20, 34],
  [21, 36],
  [23, 39],
  [24, 40],
  [26, 44],
  [28, 48],
] as const;
export function coverage(level: number) {
  const bounds = roomCoverage[level];
  return bounds ? `${bounds[0]}–${bounds[1]} מ״ר` : '—';
}

// The thumb is a local preview. Only a completed gesture sends one absolute command.
// An unreported value has no selected thumb/coverage; it is still possible to
// explicitly choose any documented preset, including the minimum.
export function RangeControl({
  title,
  value,
  min,
  max,
  unit = '',
  disabled,
  commit,
  format,
  unknown = 'לא התקבל ערך',
}: RangeProps) {
  const id = useId();
  const [draft, setDraft] = useState<number>();
  const edit = useRef<number | undefined>(undefined);
  const shown = draft ?? value;
  const position = shown ?? min;
  const display = (next: number) => (format ? format(next) : `${next}${unit}`);
  function cancel() {
    edit.current = undefined;
    setDraft(undefined);
  }
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled]);
  function finish(explicit?: number) {
    const next = edit.current ?? (value === undefined ? explicit : undefined);
    cancel();
    if (!disabled && next !== undefined && next !== value) commit(next);
  }
  return (
    <div className={'range-control' + (shown === undefined ? ' range-unset' : '')}>
      <div className="section-head">
        <label htmlFor={id}>{title}</label>
        <output htmlFor={id} dir="auto">
          {shown === undefined ? unknown : display(shown)}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={1}
        value={position}
        disabled={disabled}
        dir="ltr"
        aria-valuetext={shown === undefined ? unknown : display(shown)}
        style={{ '--progress': (position - min) / (max - min) } as CSSProperties}
        onChange={event => {
          edit.current = Number(event.currentTarget.value);
          setDraft(edit.current);
        }}
        onPointerUp={event => finish(Number(event.currentTarget.value))}
        onPointerCancel={cancel}
        onBlur={() => finish()}
        onKeyUp={event => {
          if (event.key === 'Escape') cancel();
          else if (
            ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)
          )
            finish(Number(event.currentTarget.value));
        }}
      />
      <div className="range-ends" dir="ltr">
        <span dir="auto">{display(min)}</span>
        <span dir="auto">{display(max)}</span>
      </div>
    </div>
  );
}

export function ModeIcon({ mode }: { mode: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {mode === 0 ? (
        <path d="M6 18 12 5l6 13M8.5 13h7" />
      ) : mode === 1 ? (
        <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5Z" />
      ) : mode === 2 ? (
        <path d="M12 20 4.7 12.8C.5 8.5 6.5 2 12 8c5.5-6 11.5.5 7.3 4.8Z" />
      ) : (
        <path d="M4 8c4-4 8 4 16 0M4 13c4-4 8 4 16 0M4 18c4-4 8 4 16 0" />
      )}
    </svg>
  );
}

/** One switch of the purifier, as a tile that is lit while it is on. */
export function Toggle({
  title,
  sign,
  checked,
  disabled,
  change,
}: {
  title: string;
  sign: string;
  checked: boolean;
  disabled: boolean;
  change: () => void;
}) {
  return (
    <button
      type="button"
      className="toggle"
      role="switch"
      aria-label={title}
      aria-checked={checked}
      disabled={disabled}
      onClick={change}
    >
      <Sign path={sign} />
      <span>{title}</span>
      <small>{checked ? 'פועל' : 'כבוי'}</small>
    </button>
  );
}

export function Segments({
  title,
  value,
  options,
  names,
  disabled,
  change,
}: {
  title: string;
  value?: number;
  options: number[];
  names: string[];
  disabled: boolean;
  change: (value: number) => void;
}) {
  return (
    <div className="segment-control">
      <span>{title}</span>
      <div className="choice segments" role="group" aria-label={title}>
        {options.map((option, index) => (
          <button
            type="button"
            key={option}
            aria-pressed={value === option}
            disabled={disabled}
            onClick={() => change(option)}
          >
            {names[index]}
          </button>
        ))}
      </div>
    </div>
  );
}
