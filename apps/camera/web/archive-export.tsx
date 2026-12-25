// The clip that can be saved: where it begins, the place in it, and how far its download is.
import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { ClipActions, ClipView } from '../public/archive-export.js';

/** 90 seconds are 1:30. */
function elapsed(seconds: number) {
  const at = Math.max(0, Math.floor(seconds));
  return Math.floor(at / 60) + ':' + String(at % 60).padStart(2, '0');
}

export function ClipStrip({
  view: { clip, stamp, offset, bounded, preparing, asking },
  actions,
}: {
  view: ClipView;
  actions: ClipActions | undefined;
}) {
  const duration = clip?.duration ?? 0;
  const range = useRef<HTMLInputElement>(null);
  // The module listens to the slider itself: only its own change event says that a place was chosen.
  useLayoutEffect(() => {
    if (range.current) range.current.value = String(offset);
  }, [offset, duration]);
  const download = preparing ? 'ביטול הורדה' : 'הורדת קטע';
  return (
    <section className="archive-export" aria-label="קטע להורדה" hidden={!clip}>
      <div className="archive-export-header">
        <strong>קטע להורדה</strong>
        <time className="archive-export-stamp" dateTime={clip && new Date(clip.start * 1000).toISOString()}>
          {stamp}
        </time>
      </div>
      <div className="archive-export-actions">
        <button type="button" className="button archive-clip-play" onClick={actions?.play}>
          נגן קטע
        </button>
        <div className="recording-progress" dir="ltr">
          <time className="recording-elapsed">{elapsed(offset)}</time>
          <input
            ref={range}
            type="range"
            min="0"
            max={duration}
            step="0.1"
            aria-label="מיקום בקטע להורדה"
            aria-valuetext={elapsed(offset) + ' מתוך ' + elapsed(duration)}
            style={{ '--played': (duration ? (100 * offset) / duration : 0) + '%' } as CSSProperties}
          />
          <time className="recording-total">{elapsed(duration)}</time>
        </div>
        <button
          type="button"
          className="button archive-download"
          aria-label={download}
          title={download}
          onClick={actions?.download}
        >
          <Icon name="download" />
          <span>{download}</span>
        </button>
      </div>
      <button
        type="button"
        className="button archive-clip-continue"
        hidden={!bounded}
        onClick={actions?.continuePlayback}
      >
        המשך ברצף
      </button>
      <div className="archive-export-confirm" hidden={!asking}>
        <p>הכנת ההורדה דורשת השהיית הצפייה בכרטיס.</p>
        <button type="button" className="button archive-export-prepare" onClick={actions?.prepare}>
          השהה והכן הורדה
        </button>
        <button type="button" className="button archive-export-cancel" onClick={actions?.keepWatching}>
          המשך לצפות
        </button>
      </div>
    </section>
  );
}
