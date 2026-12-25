// A small menu that opens beside its button, above everything on the page, and follows the button while it is open.
import { useId, useLayoutEffect, useRef, useState } from 'react';

type Size = { width: number; height: number };
/** Where a menu of this size should open. */
type Place = (button: DOMRect, menu: Size) => { left: number; top: number };

export const margin = 8;
/** The wanted place, moved as much as it takes to stay inside the window. */
export const inside = (wanted: number, size: number, window: number) =>
  Math.max(margin, Math.min(wanted, window - size - margin)) + 'px';

/** @param offered A choice that can no longer be made does not stay open. */
export function usePopoverMenu(place: Place, offered: boolean) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [expanded, expand] = useState(false);

  useLayoutEffect(() => {
    const popup = menu.current,
      button = trigger.current;
    if (!popup || !button) return;
    const lifetime = new AbortController();
    let tracking: AbortController | undefined;
    const position = () => {
      if (!popup.matches(':popover-open')) return;
      const size = popup.getBoundingClientRect();
      const { left, top } = place(button.getBoundingClientRect(), size);
      popup.style.left = inside(left, size.width, innerWidth);
      popup.style.top = inside(top, size.height, innerHeight);
    };
    popup.addEventListener(
      'beforetoggle',
      event => {
        // It is seen only once it is in its place.
        popup.style.visibility = event.newState === 'open' ? 'hidden' : '';
        if (event.newState === 'closed') tracking?.abort();
      },
      { signal: lifetime.signal },
    );
    popup.addEventListener(
      'toggle',
      () => {
        const open = popup.matches(':popover-open');
        expand(open);
        tracking?.abort();
        if (!open) return;
        tracking = new AbortController();
        const { signal } = tracking;
        const observer = new ResizeObserver(position);
        for (const element of [button.parentElement ?? button, popup]) observer.observe(element);
        signal.addEventListener('abort', () => observer.disconnect(), { once: true });
        window.addEventListener('resize', position, { signal });
        window.addEventListener('scroll', position, { capture: true, passive: true, signal });
        position();
        popup.style.visibility = '';
        popup.querySelector<HTMLButtonElement>('[aria-pressed="true"]:enabled')?.focus({ preventScroll: true });
      },
      { signal: lifetime.signal },
    );
    return () => {
      lifetime.abort();
      tracking?.abort();
    };
  }, [place]);
  useLayoutEffect(() => {
    if (!offered && menu.current?.matches(':popover-open')) menu.current.hidePopover();
  }, [offered]);

  return {
    id,
    trigger,
    menu,
    expanded,
    /** A choice was made: the focus returns to the button. */
    close() {
      menu.current?.hidePopover();
      trigger.current?.focus({ preventScroll: true });
    },
  };
}
