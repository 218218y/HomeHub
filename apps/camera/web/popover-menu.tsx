// A small menu that opens beside its button, above everything on the page, and follows the button while it is open.
import { useId, useLayoutEffect, useRef, useState } from 'react';

type Size = { width: number; height: number };
type Spot = { left: number; top: number; maxHeight?: number; over?: boolean };
/**
 * Where a menu of this size should open. `picture` is what the button belongs to. A place that is `over` it is asked
 * for again, once the menu took the smaller form that its styles give to `data-over`.
 */
type Place = (button: DOMRect, menu: Size, picture: DOMRect) => Spot;

export const margin = 8;
/** The wanted place, moved as much as it takes to stay inside the window. */
export const inside = (wanted: number, size: number, window: number) =>
  Math.max(margin, Math.min(wanted, window - size - margin)) + 'px';

/** Where the picture itself is seen: a video keeps its shape, so a tall screen has room around it. */
function pictureIn(screen: Element) {
  const box = screen.getBoundingClientRect();
  const { videoWidth = 0, videoHeight = 0 } = screen.querySelector<HTMLVideoElement>('.video-layer video') ?? {};
  if (!videoWidth || !videoHeight) return box;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const width = videoWidth * scale,
    height = videoHeight * scale;
  return new DOMRect(box.x + (box.width - width) / 2, box.y + (box.height - height) / 2, width, height);
}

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
    const screen = button.closest('.tile-screen') ?? button;
    const lifetime = new AbortController();
    let tracking: AbortController | undefined;
    const position = () => {
      if (!popup.matches(':popover-open')) return;
      popup.style.maxHeight = '';
      delete popup.dataset.over;
      const wanted = () => place(button.getBoundingClientRect(), popup.getBoundingClientRect(), pictureIn(screen));
      let spot = wanted();
      if (spot.over) {
        popup.dataset.over = '';
        spot = wanted();
      }
      if (spot.maxHeight) popup.style.maxHeight = spot.maxHeight + 'px';
      const { width, height } = popup.getBoundingClientRect();
      popup.style.left = inside(spot.left, width, innerWidth);
      popup.style.top = inside(spot.top, height, innerHeight);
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
        for (const element of new Set([button.parentElement ?? button, screen, popup])) observer.observe(element);
        signal.addEventListener('abort', () => observer.disconnect(), { once: true });
        window.addEventListener('resize', position, { signal });
        window.addEventListener(
          'scroll',
          // Its own list may scroll without moving it.
          event => !(event.target instanceof Node && popup.contains(event.target)) && position(),
          { capture: true, passive: true, signal },
        );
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
