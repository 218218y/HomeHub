// The dialogs of the page: the bare one, and the one with a title and a close button at its head.
import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

/** The element with the id `modal-title` inside `children` names the dialog. */
export function Dialog({ children, close, className }: { children: ReactNode; close: () => void; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  function outside(dialog: HTMLDialogElement, x: number, y: number) {
    const bounds = dialog.getBoundingClientRect();
    return x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom;
  }
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby="modal-title"
      onCancel={event => {
        event.preventDefault();
        close();
      }}
      onPointerDown={event => {
        backdropPress.current =
          event.target === event.currentTarget && outside(event.currentTarget, event.clientX, event.clientY);
      }}
      onClick={event => {
        if (
          backdropPress.current &&
          event.target === event.currentTarget &&
          outside(event.currentTarget, event.clientX, event.clientY)
        )
          close();
        backdropPress.current = false;
      }}
    >
      {children}
    </dialog>
  );
}

export function CloseButton({ close }: { close: () => void }) {
  return (
    <button type="button" className="icon-button" onClick={close} aria-label="סגירה">
      <X />
    </button>
  );
}

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  return (
    <Dialog close={close}>
      <div className="modal-header">
        <h2 id="modal-title">{title}</h2>
        <CloseButton close={close} />
      </div>
      {children}
    </Dialog>
  );
}
