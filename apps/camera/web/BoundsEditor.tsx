import { useState, useRef, type PointerEvent } from 'react';
import type { BoundsKey, CameraBounds } from '../device-observations.mts';
export type BoundsChange = { setting: BoundsKey; expected: CameraBounds; value: CameraBounds };
const edges = ['x1', 'y1', 'x2', 'y2'] as const;
const labels = ['שמאל', 'למעלה', 'ימין', 'למטה'];
const pct = (s: string) => Math.round(Number(s) * 100);
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export function BoundsEditor({
  setting,
  original,
  busy,
  save,
}: {
  setting: BoundsKey;
  original: CameraBounds;
  busy: boolean;
  save: (c: BoundsChange) => Promise<boolean>;
}) {
  const [draft, edit] = useState(original);
  const drag = useRef<{ x: number; y: number; initial: CameraBounds; corner: string; id: number } | null>(null);
  const [left, top, right, bottom] = [pct(draft.x1), pct(draft.y1), pct(draft.x2), pct(draft.y2)] as const;
  const title = setting === 'zoneBounds' ? 'גבולות אזור הזיהוי' : 'גבולות הגדר הווירטואלית';
  const changed = edges.some(k => original[k] !== draft[k]);
  function move(event: PointerEvent<SVGSVGElement>) {
    const start = drag.current;
    if (!start || busy || event.pointerId !== start.id) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const next = { ...start.initial };
    for (const axis of ['x', 'y'] as const) {
      const d =
        axis === 'x'
          ? Math.round(((event.clientX - start.x) * 100) / rect.width)
          : Math.round(((event.clientY - start.y) * 100) / rect.height);
      const lo = axis === 'x' ? 'x1' : 'y1';
      const hi = axis === 'x' ? 'x2' : 'y2';
      const a = pct(next[lo]),
        b = pct(next[hi]);
      if (start.corner === 'move') {
        const shift = clamp(d, -a, 100 - b);
        next[lo] = String((a + shift) / 100);
        next[hi] = String((b + shift) / 100);
      } else if (start.corner.includes('1' + axis)) {
        next[lo] = String(clamp(a + d, 0, b - 1) / 100);
      } else next[hi] = String(clamp(b + d, a + 1, 100) / 100);
    }
    edit(next);
  }
  return (
    <details className="camera-observation bounds-editor">
      <summary>{title}</summary>
      <p>
        תרשים יחסי של המסגרת השמורה. גררו את האזור או את הפינות, או כוונו את הקצוות באחוזים. השמירה משאירה את הזיהוי
        באזור כבוי.
      </p>
      <svg
        viewBox="0 0 160 90"
        aria-label={title}
        role="img"
        onPointerDown={e => {
          const corner = (e.target as SVGElement).dataset.handle;
          if (!corner || busy || !e.isPrimary || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { corner, x: e.clientX, y: e.clientY, initial: draft, id: e.pointerId };
        }}
        onPointerMove={move}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <rect
          data-handle="move"
          x={left * 1.6}
          y={top * 0.9}
          width={(right - left) * 1.6}
          height={(bottom - top) * 0.9}
        />
        {[left, right].flatMap((x, i) =>
          [top, bottom].map((y, j) => (
            <circle
              key={i * 2 + j}
              data-handle={String(i + 1) + 'x' + String(j + 1) + 'y'}
              cx={x * 1.6}
              cy={y * 0.9}
              r="3"
            />
          )),
        )}
      </svg>
      <fieldset disabled={busy}>
        {edges.map((key, i) => (
          <label key={key}>
            {labels[i]} <bdi>{pct(draft[key])}%</bdi>
            <input
              type="range"
              dir="ltr"
              min={i < 2 ? 0 : i === 2 ? left + 1 : top + 1}
              max={i >= 2 ? 100 : i === 0 ? right - 1 : bottom - 1}
              value={pct(draft[key])}
              onChange={e => edit({ ...draft, [key]: String(Number(e.target.value) / 100) })}
            />
          </label>
        ))}
      </fieldset>
      <footer>
        <button className="button" disabled={busy || !changed} onClick={() => edit(original)}>
          ביטול שינויים
        </button>
        <button
          className="button primary"
          disabled={!changed || busy}
          onClick={() => void save({ setting, expected: original, value: draft })}
        >
          שמירת גבולות
        </button>
      </footer>
    </details>
  );
}
