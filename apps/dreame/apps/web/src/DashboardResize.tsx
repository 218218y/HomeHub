import { useRef } from 'react';
import type { TextKey } from '../../../packages/i18n';

const min = 280;
const max = 460;
export function readDashboardWidth() {
  try {
    const width = Number(localStorage.getItem('dreame.controls.width'));
    if (width >= min && width <= max) return width;
  } catch {
    /* Browser storage is optional. */
  }
}

export function DashboardResize({
  width,
  change,
  t,
}: {
  width?: number;
  change: (width: number) => void;
  t: (key: TextKey) => string;
}) {
  const drag = useRef<{ x: number; width: number; sign: number }>(null);
  const direction = (el: HTMLElement) => (getComputedStyle(el).direction === 'rtl' ? 1 : -1);
  const currentWidth = (el: HTMLElement) =>
    el.parentElement?.querySelector('.controls')?.getBoundingClientRect().width ?? width ?? 332;
  function set(next: number) {
    const value = Math.round(Math.max(min, Math.min(max, next)));
    change(value);
    try {
      localStorage.setItem('dreame.controls.width', String(value));
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
        window.dispatchEvent(new Event('homehub:preferences-changed'));
    } catch {
      /* Browser storage is optional. */
    }
  }
  return (
    <div
      className="dashboard-resize"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('resizeControls')}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width ?? 332}
      onPointerDown={event => {
        if (event.button !== 0) return;
        const el = event.currentTarget;
        drag.current = { x: event.clientX, width: currentWidth(el), sign: direction(el) };
        el.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (start) set(start.width + (event.clientX - start.x) * start.sign);
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onKeyDown={event => {
        const el = event.currentTarget;
        const step = event.key === 'ArrowRight' ? 12 : event.key === 'ArrowLeft' ? -12 : 0;
        if (!step && !['Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        set(step ? currentWidth(el) + step * direction(el) : event.key === 'Home' ? min : max);
      }}
    />
  );
}
