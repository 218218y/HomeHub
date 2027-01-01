// A short explanation of a control whose name does not say what it does. It opens when the mouse rests on the
// control, when the keyboard reaches it, and when a finger stays on it. That long press does not work the control.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import './hint.css';

const delayMs = 450;
const gap = 8;

/** Above the control, where a finger does not cover it, or below when there is no room. */
function place(note: HTMLElement, control: HTMLElement) {
  const at = control.getBoundingClientRect();
  const { width, height } = note.getBoundingClientRect();
  const left = at.left + (at.width - width) / 2;
  const top = at.top - height - gap;
  note.style.left = Math.max(gap, Math.min(left, document.documentElement.clientWidth - width - gap)) + 'px';
  note.style.top = (top < gap ? at.bottom + gap : top) + 'px';
}

export function Hint({
  as: Container = 'span',
  text,
  children,
}: {
  as?: 'div' | 'span';
  text: string;
  /** Draws the control. It takes these properties, so that a screen reader reads the explanation too. */
  children: (described: { 'aria-describedby': string }) => ReactNode;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLSpanElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const longPress = useRef(false);
  const [open, setOpen] = useState(false);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const [bubble, control] = [note.current, box.current];
    if (!open || !bubble || !control) return;
    bubble.showPopover();
    place(bubble, control);
    const close = () => setOpen(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Only the explanation closes, and not the window that the control is in.
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('scroll', close, true);
      bubble.hidePopover();
    };
  }, [open]);

  const cancel = () => window.clearTimeout(timer.current);
  const wait = (then?: () => void) => {
    cancel();
    timer.current = window.setTimeout(() => {
      then?.();
      setOpen(true);
    }, delayMs);
  };
  const close = () => {
    cancel();
    setOpen(false);
  };
  return (
    <Container
      ref={box}
      className="hint"
      onPointerEnter={event => {
        if (event.pointerType !== 'touch') wait();
      }}
      onPointerLeave={event => {
        if (event.pointerType === 'touch') cancel();
        else close();
      }}
      onPointerDown={event => {
        longPress.current = false;
        cancel();
        if (event.pointerType === 'touch') wait(() => (longPress.current = true));
      }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onContextMenu={event => {
        if (longPress.current) event.preventDefault();
      }}
      onClickCapture={event => {
        if (!longPress.current) return;
        longPress.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onFocus={event => {
        if (event.target.matches(':focus-visible')) wait();
      }}
      onBlur={close}
    >
      {children({ 'aria-describedby': id })}
      <span ref={note} id={id} role="tooltip" popover="manual" dir="auto" className="hint-text">
        {text}
      </span>
    </Container>
  );
}
