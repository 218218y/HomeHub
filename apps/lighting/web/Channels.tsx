import { useEffect, useRef, useState, type ReactNode } from 'react';
import { actions, colorNumber, hex } from './contracts.ts';
import type { Action, LampState } from './contracts.ts';

export function Slider({
  label,
  min,
  max,
  value,
  suffix,
  disabled,
  apply,
}: {
  label: string;
  min: number;
  max: number;
  value?: number;
  suffix: string;
  disabled: boolean;
  apply: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const shown = draft ?? value;
  function commit() {
    if (draft !== undefined && draft !== value) apply(draft);
    setDraft(undefined);
  }
  return (
    <label className="slider">
      {label} <output>{shown === undefined ? '—' : shown + suffix}</output>
      <input
        dir="ltr"
        className="range"
        type="range"
        min={min}
        max={max}
        value={shown ?? min}
        disabled={disabled}
        onChange={e => setDraft(e.currentTarget.valueAsNumber)}
        onPointerUp={commit}
        onPointerCancel={() => setDraft(undefined)}
        onKeyUp={commit}
        onBlur={commit}
      />
    </label>
  );
}

export function Channels({
  state,
  disabled,
  apply,
  favorites,
}: {
  state: LampState;
  disabled: boolean;
  apply: (action: Action) => void;
  favorites: ReactNode;
}) {
  const color = hex(state.ambient_rgb ?? 15494281);
  const [draft, setDraft] = useState<string>();
  const [transition, setTransition] = useState(0);
  const colorPicker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const picker = colorPicker.current;
    if (!picker) return;
    function commit() {
      if (!picker || picker.disabled) return;
      apply({ ambient_rgb: colorNumber(picker.value), transition_ms: transition });
      setDraft(undefined);
    }
    picker.addEventListener('change', commit);
    return () => picker.removeEventListener('change', commit);
  }, [apply, transition]);
  const write = (action: Action) => apply({ ...action, transition_ms: transition });
  return (
    <>
      <div className="lighting-toolbar">
        <div className="power-actions" role="group" aria-label="מצבי תאורה">
          {(
            [
              ['on', 'הדלקת הכול'],
              ['off', 'כיבוי הכול'],
              ['main', 'ראשית בלבד'],
              ['ambient', 'הילה בלבד'],
            ] as const
          ).map(([key, text]) => (
            <button
              key={key}
              disabled={disabled}
              className={key === 'on' ? 'primary' : undefined}
              onClick={() => write(actions[key]!)}
            >
              {text}
            </button>
          ))}
        </div>
        {favorites}
      </div>
      <div className="channels">
        <article className="panel channel">
          <div className="section-head">
            <h2>תאורה ראשית</h2>
            <button
              disabled={disabled || state.main_power === undefined}
              aria-pressed={state.main_power ?? false}
              onClick={() => write({ main_power: !state.main_power })}
            >
              {state.main_power ? 'כיבוי' : 'הדלקה'}
            </button>
          </div>
          <Slider
            label="עוצמה ראשית"
            min={1}
            max={100}
            value={state.main_brightness}
            suffix="%"
            disabled={disabled || !state.main_power}
            apply={main_brightness => write({ main_brightness })}
          />
          <Slider
            label="גוון לבן ראשי"
            min={2700}
            max={6500}
            value={state.main_kelvin}
            suffix="K"
            disabled={disabled || !state.main_power || Boolean(state.main_night)}
            apply={main_kelvin => write({ main_kelvin })}
          />
          <div className="segmented">
            {[false, true].map(night => (
              <button
                key={String(night)}
                disabled={disabled || !state.main_power}
                aria-pressed={night === state.main_night}
                onClick={() => write({ main_night: night })}
              >
                {night ? 'תאורת לילה' : 'תאורת יום'}
              </button>
            ))}
          </div>
        </article>
        <article className="panel channel">
          <div className="section-head">
            <h2>הילה אחורית</h2>
            <button
              disabled={disabled || state.ambient_power === undefined}
              aria-pressed={state.ambient_power ?? false}
              onClick={() => write({ ambient_power: !state.ambient_power })}
            >
              {state.ambient_power ? 'כיבוי' : 'הדלקה'}
            </button>
          </div>
          <Slider
            label="עוצמת הילה"
            min={1}
            max={100}
            value={state.ambient_brightness}
            suffix="%"
            disabled={disabled || !state.ambient_power}
            apply={ambient_brightness => write({ ambient_brightness })}
          />
          <form
            className="color-row"
            onSubmit={e => {
              e.preventDefault();
              write({ ambient_rgb: colorNumber(draft ?? color) });
              setDraft(undefined);
            }}
          >
            <label>
              צבע ההילה
              <input
                ref={colorPicker}
                type="color"
                value={draft && /^#[0-9a-f]{6}$/i.test(draft) ? draft : color}
                disabled={disabled || !state.ambient_power}
                onChange={e => setDraft(e.target.value)}
              />
            </label>
            <label>
              צבע HEX
              <input
                value={draft ?? color}
                dir="ltr"
                maxLength={7}
                required
                pattern="#[0-9a-fA-F]{6}"
                disabled={disabled || !state.ambient_power}
                onChange={e => setDraft(e.target.value)}
              />
            </label>
            <button disabled={disabled || !state.ambient_power}>החל צבע</button>
          </form>
          <Slider
            label="רוויה"
            min={0}
            max={100}
            value={state.ambient_saturation}
            suffix="%"
            disabled={disabled || !state.ambient_power}
            apply={ambient_saturation => write({ ambient_saturation, ambient_hue: state.ambient_hue ?? 0 })}
          />
          <Slider
            label="גוון לבן של ההילה"
            min={2700}
            max={6500}
            value={state.ambient_kelvin}
            suffix="K"
            disabled={disabled || !state.ambient_power}
            apply={ambient_kelvin => write({ ambient_kelvin })}
          />
        </article>
      </div>
      <label>
        מעבר ידני{' '}
        <select value={transition} onChange={event => setTransition(Number(event.target.value))}>
          <option value={0}>מיידי</option>
          <option value={500}>חצי שנייה</option>
          <option value={1000}>שנייה</option>
          <option value={2500}>2.5 שניות</option>
        </select>
      </label>
    </>
  );
}
