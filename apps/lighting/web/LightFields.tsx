// The two lights of the lamp, as the control page and the editor of a profile offer them.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { colorNumber, hex } from './contracts.ts';
import type { Action, LampState } from './contracts.ts';
import { Icon } from './icons.tsx';
import {
  colorTone,
  coolest,
  haloColor,
  haloKind,
  haloSummary,
  kelvinColor,
  lightStyle,
  mainSummary,
  toneColor,
  usualHalo,
  warmest,
} from './light.ts';

/** `change` shows a value that is still being chosen, `commit` takes the chosen one, `cancel` forgets it. */
export type LightEdit = {
  change: (action: Action) => void;
  commit: (action: Action) => void;
  cancel: () => void;
};

type Look = 'level' | 'white' | 'hue' | 'saturation';

export function Track({
  label,
  name = label,
  look,
  min,
  max,
  step = 1,
  value,
  shown,
  disabled,
  change,
  commit,
  cancel,
}: {
  label: string;
  name?: string;
  look: Look;
  min: number;
  max: number;
  step?: number;
  value: number | undefined;
  shown: string;
  disabled: boolean;
  change: (value: number) => void;
  commit: (value: number) => void;
  cancel: () => void;
}) {
  const moved = useRef<{ from: number | undefined; to: number }>(undefined);
  function finish() {
    const chosen = moved.current;
    moved.current = undefined;
    if (!chosen) return;
    if (chosen.to === chosen.from) cancel();
    else commit(chosen.to);
  }
  const part = value === undefined ? 0 : (value - min) / (max - min);
  return (
    <label className="track" data-look={look} data-known={value !== undefined}>
      <span className="track-head">
        {label}
        <output>{value === undefined ? '—' : shown}</output>
      </span>
      <input
        aria-label={name}
        aria-valuetext={value === undefined ? 'לא ידוע' : shown}
        dir="ltr"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value ?? min}
        disabled={disabled}
        style={{ '--part': part } as CSSProperties}
        onChange={event => {
          const to = event.currentTarget.valueAsNumber;
          moved.current = { from: moved.current ? moved.current.from : value, to };
          change(to);
        }}
        onPointerUp={finish}
        onPointerCancel={() => {
          moved.current = undefined;
          cancel();
        }}
        onKeyUp={finish}
        onBlur={finish}
      />
    </label>
  );
}

/** One light with its switch, on a surface in the colour of what it gives. */
export function LightCard({
  title,
  kind,
  light,
  on,
  disabled,
  toggle,
  children,
}: {
  title: string;
  kind: 'main' | 'halo';
  light: LampState;
  on: boolean | undefined;
  disabled: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  const label = title + ' · ' + (on ? 'כיבוי' : 'הדלקה');
  return (
    <article
      className="light-card"
      data-light={kind}
      data-on={on === true}
      style={lightStyle(light) as CSSProperties}
      aria-label={title}
    >
      <header>
        <span className="light-sign">
          <Icon name={kind} />
        </span>
        <div>
          <h2>{title}</h2>
          <p>{kind === 'main' ? mainSummary(light) : haloSummary(light)}</p>
        </div>
        <button
          type="button"
          className="power"
          disabled={disabled || on === undefined}
          aria-pressed={on === true}
          aria-label={label}
          title={label}
          onClick={toggle}
        >
          <Icon name="power" />
        </button>
      </header>
      {children}
    </article>
  );
}

const whitePresets: [string, number][] = [
  ['חם', 2700],
  ['טבעי', 4000],
  ['קר', 5000],
  ['אור יום', 6500],
];

/** A white from warm to cool: four usual ones, and every one between them. */
function WhiteField({
  name,
  value,
  disabled,
  change,
  commit,
  cancel,
}: {
  name: string;
  value: number | undefined;
  disabled: boolean;
  change: (kelvin: number) => void;
  commit: (kelvin: number) => void;
  cancel: () => void;
}) {
  return (
    <>
      <div className="whites" role="group" aria-label={name + ' · גוונים מוכנים'}>
        {whitePresets.map(([title, kelvin]) => (
          <button
            type="button"
            key={kelvin}
            style={{ '--swatch': hex(kelvinColor(kelvin)) } as CSSProperties}
            aria-pressed={value === kelvin}
            disabled={disabled}
            onClick={() => commit(kelvin)}
          >
            {title}
          </button>
        ))}
      </div>
      <Track
        label="גוון"
        name={name}
        look="white"
        min={warmest}
        max={coolest}
        step={50}
        value={value}
        shown={value + 'K'}
        disabled={disabled}
        change={change}
        commit={commit}
        cancel={cancel}
      />
    </>
  );
}

export function MainFields({
  light,
  disabled,
  change,
  commit,
  cancel,
}: { light: LampState; disabled: boolean } & LightEdit) {
  return (
    <>
      <Track
        label="עוצמה"
        name="עוצמה ראשית"
        look="level"
        min={1}
        max={100}
        value={light.main_brightness}
        shown={light.main_brightness + '%'}
        disabled={disabled}
        change={main_brightness => change({ main_brightness })}
        commit={main_brightness => commit({ main_brightness })}
        cancel={cancel}
      />
      <WhiteField
        name="גוון לבן ראשי"
        value={light.main_night ? undefined : light.main_kelvin}
        disabled={disabled || Boolean(light.main_night)}
        change={main_kelvin => change({ main_kelvin })}
        commit={main_kelvin => commit({ main_kelvin })}
        cancel={cancel}
      />
      <div className="choice" role="group" aria-label="סוג התאורה">
        {[false, true].map(night => (
          <button
            type="button"
            key={String(night)}
            disabled={disabled}
            aria-pressed={night === light.main_night}
            onClick={() => commit({ main_night: night })}
          >
            <Icon name={night ? 'moon' : 'sun'} />
            {night ? 'תאורת לילה' : 'תאורת יום'}
          </button>
        ))}
      </div>
    </>
  );
}

const presets: [string, number][] = [
  ['ענבר', 0xff9a3c],
  ['אדום', 0xff3b30],
  ['ורוד', 0xff5fa2],
  ['סגול', 0x9b4dff],
  ['כחול', 0x3f6bff],
  ['טורקיז', 0x22c7d6],
  ['ירוק', 0x35d06b],
];

/** Any colour, from the picker of the browser. It reports every shade on the way, and the chosen one at its close. */
export function ColorPicker({
  label,
  value,
  disabled,
  change,
  commit,
}: {
  label: string;
  value: number;
  disabled: boolean;
  change: (color: number) => void;
  commit: (color: number) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const picker = input.current;
    if (!picker) return;
    const choose = () => {
      if (!picker.disabled) commit(colorNumber(picker.value));
    };
    picker.addEventListener('change', choose);
    return () => picker.removeEventListener('change', choose);
  }, [commit]);
  return (
    <label className="swatch any-color" title={label}>
      <input
        ref={input}
        type="color"
        aria-label={label}
        value={hex(value)}
        disabled={disabled}
        onChange={event => change(colorNumber(event.target.value))}
      />
    </label>
  );
}

/** The exact code of a colour, for whoever has one to copy. */
function ColorCode({ value, disabled, commit }: { value: number; disabled: boolean; commit: (color: number) => void }) {
  const [draft, setDraft] = useState<string>();
  const text = draft ?? hex(value);
  const valid = /^#[0-9a-f]{6}$/i.test(text);
  function apply() {
    if (!valid || disabled) return;
    commit(colorNumber(text));
    setDraft(undefined);
  }
  return (
    <details className="color-code">
      <summary>קוד צבע מדויק</summary>
      <div>
        <input
          aria-label="קוד הצבע"
          aria-invalid={!valid}
          value={text}
          dir="ltr"
          maxLength={7}
          disabled={disabled}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            apply();
          }}
        />
        <button type="button" disabled={disabled || !valid} onClick={apply}>
          החל צבע
        </button>
      </div>
    </details>
  );
}

function HaloColor({ light, disabled, change, commit, cancel }: { light: LampState; disabled: boolean } & LightEdit) {
  // A white halo keeps the colour that it had before in mind.
  const color = haloKind(light) === 'white' ? (light.ambient_rgb ?? usualHalo) : haloColor(light);
  const known = light.ambient_rgb !== undefined || light.ambient_hue !== undefined;
  const { hue, saturation } =
    haloKind(light) === 'tone'
      ? { hue: light.ambient_hue ?? 0, saturation: light.ambient_saturation ?? 100 }
      : colorTone(color);
  const tone = (ambient_hue: number, ambient_saturation: number): Action => ({ ambient_hue, ambient_saturation });
  return (
    <div className="halo-color" style={{ '--tone': hex(toneColor(hue, 100)) } as CSSProperties}>
      <div className="swatches" role="group" aria-label="צבעים מוכנים">
        {presets.map(([name, preset]) => (
          <button
            type="button"
            key={name}
            className="swatch"
            style={{ '--swatch': hex(preset) } as CSSProperties}
            aria-label={name}
            title={name}
            aria-pressed={preset === color}
            disabled={disabled}
            onClick={() => commit({ ambient_rgb: preset })}
          />
        ))}
        <ColorPicker
          label="צבע ההילה"
          value={color}
          disabled={disabled}
          change={ambient_rgb => change({ ambient_rgb })}
          commit={ambient_rgb => commit({ ambient_rgb })}
        />
      </div>
      <Track
        label="צבע"
        name="גוון הצבע"
        look="hue"
        min={0}
        max={359}
        value={known ? hue : undefined}
        shown={hue + '°'}
        disabled={disabled}
        change={value => change(tone(value, saturation || 100))}
        commit={value => commit(tone(value, saturation || 100))}
        cancel={cancel}
      />
      <Track
        label="רוויה"
        look="saturation"
        min={0}
        max={100}
        value={known ? saturation : undefined}
        shown={saturation + '%'}
        disabled={disabled}
        change={value => change(tone(hue, value))}
        commit={value => commit(tone(hue, value))}
        cancel={cancel}
      />
      <ColorCode value={color} disabled={disabled} commit={ambient_rgb => commit({ ambient_rgb })} />
    </div>
  );
}

export function HaloFields({
  light,
  disabled,
  change,
  commit,
  cancel,
}: { light: LampState; disabled: boolean } & LightEdit) {
  const now = haloKind(light) === 'white' ? 'white' : 'color';
  // The page follows the lamp, until another kind of colour is opened beside the one that it shows.
  const [opened, open] = useState<{ beside: 'white' | 'color'; kind: 'white' | 'color' }>();
  const kind = opened?.beside === now ? opened.kind : now;
  const edit = { change, commit, cancel };
  return (
    <>
      <Track
        label="עוצמה"
        name="עוצמת הילה"
        look="level"
        min={1}
        max={100}
        value={light.ambient_brightness}
        shown={light.ambient_brightness + '%'}
        disabled={disabled}
        change={ambient_brightness => change({ ambient_brightness })}
        commit={ambient_brightness => commit({ ambient_brightness })}
        cancel={cancel}
      />
      <div className="choice" role="group" aria-label="אור ההילה">
        {(['color', 'white'] as const).map(choice => (
          <button
            type="button"
            key={choice}
            disabled={disabled}
            aria-pressed={kind === choice}
            onClick={() => open({ beside: now, kind: choice })}
          >
            <Icon name={choice === 'color' ? 'color' : 'sun'} />
            {choice === 'color' ? 'צבעוני' : 'לבן'}
          </button>
        ))}
      </div>
      {kind === 'color' ? (
        <HaloColor light={light} disabled={disabled} {...edit} />
      ) : (
        <WhiteField
          name="גוון לבן של ההילה"
          value={light.ambient_kelvin}
          disabled={disabled}
          change={ambient_kelvin => change({ ambient_kelvin })}
          commit={ambient_kelvin => commit({ ambient_kelvin })}
          cancel={cancel}
        />
      )}
    </>
  );
}
