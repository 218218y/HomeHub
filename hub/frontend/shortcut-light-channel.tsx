import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Range } from './native-shortcut-contract.mts';

const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];

/**
 * One light of the lamp: its name and brightness, its power button and a slider.
 * A brightness is sent once, when the finger or the key is released, as in the
 * Lighting application. A page scroll that began on the slider sends nothing.
 */
export function LightChannel({
  label,
  on,
  power,
  range,
  sending,
  disabled,
  commit,
}: {
  label: string;
  on: boolean;
  power: ReactNode;
  range?: Range;
  /** The brightness on its way to the lamp, shown until the lamp is read again. */
  sending?: number;
  disabled: boolean;
  commit: (value: number) => void;
}) {
  const edit = useRef<number | undefined>(undefined);
  const [draft, setDraft] = useState<number>();
  const value = draft ?? sending ?? range?.value;
  function change(next: number | undefined) {
    edit.current = next;
    setDraft(next);
  }
  useEffect(() => {
    if (!disabled) return;
    edit.current = undefined;
    setDraft(undefined);
  }, [disabled]);
  function finish() {
    const next = edit.current;
    change(undefined);
    if (!disabled && next !== undefined && next !== range?.value) commit(next);
  }
  return (
    <div className="shortcut-light-channel" role="group" aria-label={label} data-on={on}>
      <div>
        <strong>{label}</strong>
        <span>
          <bdi>{on ? (value === undefined ? 'דולקת' : value + '%') : 'כבויה'}</bdi>
        </span>
      </div>
      {power}
      {range && value !== undefined ? (
        <input
          className="shortcut-slider"
          type="range"
          dir="ltr"
          min={range.min}
          max={range.max}
          step={1}
          value={value}
          disabled={disabled}
          aria-label={range.label}
          aria-valuetext={value + '%'}
          style={{ '--level': (value - range.min) / (range.max - range.min) } as CSSProperties}
          onChange={event => change(event.currentTarget.valueAsNumber)}
          onPointerUp={finish}
          onPointerCancel={() => change(undefined)}
          onBlur={finish}
          onKeyUp={event => {
            if (event.key === 'Escape') change(undefined);
            else if (keys.includes(event.key)) finish();
          }}
        />
      ) : (
        <span className="shortcut-slider" aria-hidden="true" />
      )}
    </div>
  );
}
