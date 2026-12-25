import { useId, useLayoutEffect, useRef, useState } from 'react';

const labels = { auto: 'Auto', high: 'High', low: 'Low' };
export type Profile = keyof typeof labels;
export type Quality = {
  dimensions?: string;
  available?: boolean;
  original?: boolean | undefined;
  requested?: 'low' | 'high' | undefined;
  pending?: boolean | undefined;
  applying?: boolean;
  failed?: boolean;
};

export function LiveQualityControls({
  quality,
  value,
  choose,
}: {
  quality: Quality;
  value: Profile;
  choose: (value: Profile) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, expand] = useState(false);
  const { dimensions, available, original, requested, pending, applying, failed } = quality;
  const descriptions = { auto: 'אוטומטית', high: original ? 'איכות מקורית' : 'איכות גבוהה', low: 'חסכונית' };
  const message = applying
    ? 'שולח שינוי איכות למצלמה…'
    : failed
      ? 'השינוי לא אושר. ניתן לבחור שוב; השידור נשאר פתוח'
      : pending
        ? 'ממתין להחלת הבחירה'
        : requested
          ? 'התבקשה בחיבור הנוכחי: ' + descriptions[requested]
          : 'הבחירה תוחל בחיבור הבא';

  useLayoutEffect(() => {
    const popup = menu.current,
      anchor = trigger.current;
    if (!popup || !anchor) return;
    const lifetime = new AbortController();
    let tracking: AbortController | undefined;
    const stopTracking = () => {
      tracking?.abort();
      tracking = undefined;
    };
    function position() {
      if (!popup || !anchor || !popup.matches(':popover-open')) return;
      const bounds = anchor.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const below = bounds.bottom + 6,
        above = bounds.top - height - 6;
      const top = below + height <= innerHeight - 8 || above < 8 ? below : above;
      popup.style.left = Math.max(8, Math.min(bounds.right - width, innerWidth - width - 8)) + 'px';
      popup.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
    }
    popup.addEventListener(
      'beforetoggle',
      event => {
        popup.style.visibility = event.newState === 'open' ? 'hidden' : '';
        if (event.newState === 'closed') stopTracking();
      },
      { signal: lifetime.signal },
    );
    popup.addEventListener(
      'toggle',
      () => {
        const open = popup.matches(':popover-open');
        expand(open);
        if (!open) return;
        stopTracking();
        tracking = new AbortController();
        const observer = new ResizeObserver(position);
        observer.observe(anchor.parentElement ?? anchor);
        observer.observe(popup);
        tracking.signal.addEventListener('abort', () => observer.disconnect(), { once: true });
        window.addEventListener('resize', position, { signal: tracking.signal });
        window.addEventListener('scroll', position, { capture: true, passive: true, signal: tracking.signal });
        position();
        popup.style.visibility = '';
        popup.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
      },
      { signal: lifetime.signal },
    );
    return () => {
      lifetime.abort();
      stopTracking();
    };
  }, []);
  // A choice that can no longer be made does not stay open.
  useLayoutEffect(() => {
    if (!available && menu.current?.matches(':popover-open')) menu.current.hidePopover();
  }, [available]);

  return (
    <>
      <button
        ref={trigger}
        className="tile-quality-choice"
        type="button"
        aria-label={'איכות וידאו: ' + descriptions[value]}
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
        hidden={!available}
      >
        {labels[value]}
      </button>
      <output
        className="tile-resolution"
        dir="ltr"
        aria-label="רזולוציית הווידאו המדווחת"
        hidden={available || !dimensions}
      >
        {dimensions}
      </output>
      <div ref={menu} id={id} className="tile-quality-menu" popover="auto" role="group" aria-label="בחירת איכות וידאו">
        <strong>איכות וידאו</strong>
        {(['auto', 'high', 'low'] as const).map(profile => (
          <button
            key={profile}
            type="button"
            value={profile}
            aria-pressed={profile === value}
            onClick={() => {
              if (!available) return;
              menu.current?.hidePopover();
              trigger.current?.focus({ preventScroll: true });
              choose(profile);
            }}
          >
            <span className="quality-label">{descriptions[profile]}</span>
            <span className="quality-code" dir="ltr">
              {labels[profile]}
            </span>
          </button>
        ))}
        <div className="quality-details">
          <span hidden={!dimensions}>
            רזולוציה בפועל{' '}
            <output className="tile-quality-resolution" dir="ltr">
              {dimensions}
            </output>
          </span>
          <small className="tile-quality-connection">{message}</small>
        </div>
      </div>
    </>
  );
}
