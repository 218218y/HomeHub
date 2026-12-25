// A panel that opens from the timeline above everything on the page, so that a small tile does not cut it. The page
// modules know which one is open. It follows its button while it is open, and a press outside closes it.
import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import type { Menu } from '../public/archive-view.js';
import { inside, margin } from './popover-menu.tsx';

/** On the left side of the picture, when there is room for it above the timeline. */
function overPicture(panel: HTMLElement, overlay: Element, timeline: DOMRect) {
  const workspace = overlay.parentElement;
  const picture = workspace?.querySelector('.archive-screen:not([hidden])') ?? workspace?.querySelector('.tile-screen');
  const bounds = picture?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return false;
  const top = Math.max(margin, bounds.top + margin);
  const bottom = Math.min(innerHeight - margin, timeline.top - margin, bounds.bottom - margin);
  if (bottom - top < 100) return false;
  panel.style.maxHeight = bottom - top + 'px';
  panel.style.width = Math.min(300, Math.max(140, bounds.width - 2 * margin), innerWidth - 2 * margin) + 'px';
  panel.style.left = inside(bounds.left + margin, panel.getBoundingClientRect().width, innerWidth);
  panel.style.top = top + 'px';
  return true;
}

/** Above the timeline, or below it when there is more room there. */
function besideTimeline(panel: HTMLElement, button: DOMRect, timeline: DOMRect) {
  const above = timeline.top - 2 * margin;
  const below = innerHeight - timeline.bottom - 2 * margin;
  const upward = above >= Math.min(180, below);
  panel.style.removeProperty('width');
  panel.style.maxHeight = Math.max(44, Math.min(280, upward ? above : below)) + 'px';
  const { width, height } = panel.getBoundingClientRect();
  panel.style.left = inside(button.right - width, width, innerWidth);
  panel.style.top = inside(upward ? timeline.top - height - margin : timeline.bottom + margin, height, innerHeight);
}

/** Shows the panel until the returned function is called. */
function show(details: HTMLElement, panel: HTMLElement, onPicture: boolean, close: () => void) {
  const overlay = details.closest('.archive-overlay') ?? details;
  const button = details.querySelector('summary') ?? details;
  const listeners = new AbortController();
  const { signal } = listeners;
  function position() {
    const timeline = (details.closest('.archive-day-rail') ?? overlay).getBoundingClientRect();
    if (onPicture && overPicture(panel, overlay, timeline)) return;
    besideTimeline(panel, button.getBoundingClientRect(), timeline);
  }
  const follow = () => {
    const { width, height } = button.getBoundingClientRect();
    // Its button is no longer on the page.
    if (!width || !height) close();
    else position();
  };
  const resize = new ResizeObserver(follow);
  panel.showPopover();
  position();
  document.addEventListener(
    'pointerdown',
    event => {
      if (event.target instanceof Node && !details.contains(event.target)) close();
    },
    { capture: true, signal },
  );
  window.addEventListener('resize', follow, { signal });
  window.addEventListener('scroll', follow, { capture: true, signal });
  for (const element of [overlay, panel, button]) resize.observe(element);
  return () => {
    listeners.abort();
    resize.disconnect();
    if (panel.matches(':popover-open')) panel.hidePopover();
  };
}

export function ArchiveMenu({
  name,
  open,
  choose,
  className,
  panelClass,
  hidden,
  onPicture = false,
  button,
  children,
}: {
  name: Menu;
  open: boolean;
  /** Opens one of the panels, or closes the open one. */
  choose: ((menu: Menu | undefined) => void) | undefined;
  className: string;
  panelClass: string;
  hidden?: boolean;
  onPicture?: boolean;
  button: { label: string; title: string; face: ReactNode; className?: string; ref?: Ref<HTMLElement> };
  children: ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !choose || !details.current || !panel.current) return undefined;
    return show(details.current, panel.current, onPicture, () => choose(undefined));
  }, [open, choose, onPicture]);
  return (
    <details ref={details} className={className} data-archive-popover={name} open={open} hidden={hidden}>
      <summary
        ref={button.ref}
        className={button.className}
        aria-label={button.label}
        title={button.title}
        onClick={event => {
          // Which panel is open is known to the modules, and not only to this element.
          event.preventDefault();
          choose?.(open ? undefined : name);
        }}
      >
        {button.face}
      </summary>
      <div ref={panel} className={panelClass} popover="manual">
        {children}
      </div>
    </details>
  );
}
