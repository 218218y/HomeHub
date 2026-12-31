import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Point } from '../../../../packages/api-contracts';

const px = parseFloat;

/** The size of the drawing area, without its frame. Undefined until the browser laid it out. */
export function useStageSize() {
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Point>();
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    function measure(width: number, height: number) {
      setSize(previous =>
        !(width > 0 && height > 0)
          ? undefined
          : previous?.[0] === width && previous?.[1] === height
            ? previous
            : [width, height],
      );
    }
    const css = getComputedStyle(element);
    measure(
      px(css.width) - px(css.borderLeftWidth) - px(css.borderRightWidth) - px(css.paddingLeft) - px(css.paddingRight),
      px(css.height) - px(css.borderTopWidth) - px(css.borderBottomWidth) - px(css.paddingTop) - px(css.paddingBottom),
    );
    // The drawing takes the new size in the frame that shows it. Later, the map would be seen, and pressed,
    // for a moment where it no longer is.
    const observer = new ResizeObserver(
      ([entry]) => entry && flushSync(() => measure(entry.contentRect.width, entry.contentRect.height)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { stage, size };
}

export function useFullscreen() {
  const panel = useRef<HTMLElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const changed = () => setFullscreen(document.fullscreenElement === panel.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  function toggle() {
    const operation = fullscreen ? document.exitFullscreen() : panel.current?.requestFullscreen();
    void operation?.catch(() => undefined);
  }
  return { panel, fullscreen, toggle };
}
