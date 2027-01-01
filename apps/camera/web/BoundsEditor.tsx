import { useState, useRef, useEffect, type PointerEvent } from 'react';
import type { BoundsKey, CameraBounds } from '../device-observations.mts';
export type BoundsChange = { setting: BoundsKey; expected: CameraBounds; value: CameraBounds };
const edges = ['x1', 'y1', 'x2', 'y2'] as const;

const pct = (s: string) => Math.round(Number(s) * 100);
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
export function BoundsEditor({
  setting,
  original,
  busy,
  save,
  liveVideo,
}: {
  setting: BoundsKey;
  original: CameraBounds;
  busy: boolean;
  liveVideo: () => HTMLVideoElement | undefined;
  save: (c: BoundsChange) => Promise<boolean>;
}) {
  const [draft, edit] = useState(original);
  const drag = useRef<{ x: number; y: number; initial: CameraBounds; corner: string; id: number } | null>(null);
  const [left, top, right, bottom] = [pct(draft.x1), pct(draft.y1), pct(draft.x2), pct(draft.y2)] as const;
  const title = setting === 'zoneBounds' ? 'גבולות אזור הזיהוי' : 'גבולות הגדר הווירטואלית';
  const changed = edges.some(k => original[k] !== draft[k]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [open, setOpen] = useState(false);
  const [refresh, reload] = useState(0);
  const [stamp, show] = useState('');
  useEffect(() => {
    const surface = canvas.current;
    if (!open || !surface) return;
    const until = Date.now() + 7000;
    let timer = 0;
    let seen: HTMLVideoElement | undefined;
    let time = 0;
    function sample() {
      if (!surface) return;
      const video = liveVideo();
      if (
        video &&
        video === seen &&
        !video.paused &&
        video.readyState >= 2 &&
        video.videoWidth &&
        video.videoHeight &&
        video.currentTime > time
      ) {
        const context = surface.getContext('2d');
        if (context) {
          surface.width = video.videoWidth;
          surface.height = video.videoHeight;
          context.drawImage(video, 0, 0);
          show(new Date().toLocaleTimeString('he-IL'));
          return;
        }
      }
      if (video !== seen) {
        seen = video;
        time = video?.currentTime ?? 0;
      }
      if (Date.now() < until) timer = window.setTimeout(sample, 160);
      else show('missing');
    }
    sample();
    return () => window.clearTimeout(timer);
  }, [open, refresh, liveVideo]);
  const ready = Boolean(stamp && stamp !== 'missing');
  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!ready || !start || busy || event.pointerId !== start.id) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    adjust(
      start.initial,
      start.corner,
      Math.round(((event.clientX - start.x) * 100) / rect.width),
      Math.round(((event.clientY - start.y) * 100) / rect.height),
    );
  }
  function adjust(initial: CameraBounds, corner: string, dx: number, dy: number) {
    const next = { ...initial };
    for (const axis of ['x', 'y'] as const) {
      const d = axis === 'x' ? dx : dy;
      const lo = axis === 'x' ? 'x1' : 'y1';
      const hi = axis === 'x' ? 'x2' : 'y2';
      const a = pct(next[lo]),
        b = pct(next[hi]);
      if (corner === 'move') {
        const shift = clamp(d, -a, 100 - b);
        next[lo] = String((a + shift) / 100);
        next[hi] = String((b + shift) / 100);
      } else if (corner.includes('1' + axis)) {
        next[lo] = String(clamp(a + d, 0, b - 1) / 100);
      } else next[hi] = String(clamp(b + d, a + 1, 100) / 100);
    }
    edit(next);
  }
  return (
    <details
      className="camera-observation bounds-editor"
      onToggle={event => {
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open) {
          show('');
          drag.current = null;
        }
      }}
    >
      <summary>{title}</summary>
      {open && (
        <>
          <p>גררו את המסגרת כדי להזיז אותה, או את הפינות לשינוי הגודל. במקלדת בחרו פינה או מסגרת והשתמשו בחצים.</p>
          <div className="bounds-tools">
            <span role="status">
              {ready
                ? 'תמונה מהשידור · ' + stamp
                : stamp === 'missing'
                  ? 'אין תמונה עדכנית. הפעילו שידור חי במצלמה זו ונסו שוב.'
                  : 'ממתינים לתמונה מהשידור החי…'}
            </span>
            <button
              type="button"
              className="button"
              disabled={busy || !stamp}
              onClick={() => {
                show('');
                reload(n => n + 1);
              }}
            >
              רענון תמונה
            </button>
          </div>
          <div className="bounds-stage" hidden={!ready} dir="ltr">
            <canvas ref={canvas} aria-label="תמונה מהעדשה שנבחרה" />
            <div
              className="bounds-surface"
              onPointerDown={e => {
                const corner = (e.target as HTMLElement).dataset.handle;
                if (!corner || !ready || busy || !e.isPrimary || e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = { corner, x: e.clientX, y: e.clientY, initial: draft, id: e.pointerId };
              }}
              onPointerMove={move}
              onLostPointerCapture={() => {
                drag.current = null;
              }}
            >
              <div
                className="bounds-box"
                style={{ left: left + '%', top: top + '%', width: right - left + '%', height: bottom - top + '%' }}
              >
                {['move', '1x1y', '2x1y', '1x2y', '2x2y'].map((part, i) => (
                  <button
                    type="button"
                    disabled={busy}
                    key={part}
                    data-handle={part}
                    aria-label={['הזזת המסגרת', 'שמאל למעלה', 'ימין למעלה', 'שמאל למטה', 'ימין למטה'][i]}
                    onKeyDown={event => {
                      const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
                      const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
                      if (!dx && !dy) return;
                      event.preventDefault();
                      adjust(draft, part, dx, dy);
                    }}
                  />
                ))}
              </div>
            </div>
          </div>
          <p>
            {setting === 'zoneBounds'
              ? 'אחרי השמירה הפעילו את אזור הזיהוי בנפרד.'
              : 'אחרי השמירה הפעילו את הגדר הווירטואלית בנפרד.'}
          </p>
          <footer>
            <button className="button" disabled={busy || !changed} onClick={() => edit(original)}>
              ביטול שינויים
            </button>
            <button
              className="button primary"
              disabled={!ready || !changed || busy}
              onClick={() => void save({ setting, expected: original, value: draft })}
            >
              שמירת גבולות
            </button>
          </footer>
        </>
      )}
    </details>
  );
}
