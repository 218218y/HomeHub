import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

type RangeProps = { title: string; value: number; min: number; max: number; unit?: string; disabled: boolean; commit: (value: number) => void };

// The thumb is a local preview. Only a completed gesture sends one absolute command.
export function RangeControl({ title, value, min, max, unit = '', disabled, commit }: RangeProps) {
  const id = useId();
  const [draft, setDraft] = useState<number>();
  const edit = useRef<number | undefined>(undefined);
  const shown = draft ?? value;
  function cancel() { edit.current = undefined; setDraft(undefined); }
  useEffect(() => { if (disabled) cancel(); }, [disabled]);
  function finish() {
    const next = edit.current;
    cancel();
    if (!disabled && next !== undefined && next !== value) commit(next);
  }
  return <div className="range-control">
    <div className="section-head"><label htmlFor={id}>{title}</label><output htmlFor={id} dir="ltr">{shown}{unit}</output></div>
    <input id={id} type="range" min={min} max={max} step={1} value={shown} disabled={disabled} dir="ltr"
      style={{ '--progress': `${100 * (shown - min) / (max - min)}%` } as CSSProperties}
      onChange={event => { edit.current = Number(event.currentTarget.value); setDraft(edit.current); }}
      onPointerUp={finish} onPointerCancel={cancel} onBlur={finish}
      onKeyUp={event => { if (event.key === 'Escape') cancel(); else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) finish(); }} />
    <div className="range-ends" dir="ltr"><span>{min}{unit}</span><span>{max}{unit}</span></div>
  </div>;
}

export function Toggle({ title, checked, disabled, change }: { title: string; checked: boolean; disabled: boolean; change: () => void }) {
  return <button type="button" className="toggle-row" role="switch" aria-label={title} aria-checked={checked} disabled={disabled} onClick={change}>
    <span>{title}</span><span className="switch-track" aria-hidden="true"><i /></span>
  </button>;
}

export function Segments({ title, value, options, names, disabled, change }: { title: string; value: number; options: number[]; names?: string[]; disabled: boolean; change: (value: number) => void }) {
  return <div className="segment-control"><span>{title}</span><div className="segments" role="group" aria-label={title}>
    {options.map((option, index) => <button type="button" key={option} aria-pressed={value === option} disabled={disabled} onClick={() => change(option)}>{names?.[index] ?? option}</button>)}
  </div></div>;
}

export function PurifierIcon({ className }: { className?: string }) {
  return <svg className={className} viewBox="0 0 48 60" fill="none" aria-hidden="true"><rect x="8" y="5" width="32" height="50" rx="8" stroke="currentColor" strokeWidth="2.5"/><path d="M12 12h24M12 15h24" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><circle cx="24" cy="25" r="6" stroke="currentColor" strokeWidth="2"/><path d="M15 39h18M15 43h18M15 47h18" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeDasharray="1 3"/></svg>;
}
