import { useEffect, useId, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { X } from 'lucide-react';

export function Modal({
  title,
  closeLabel,
  children,
  close,
  className,
  descriptionId,
  initialFocusRef,
}: {
  title: string;
  closeLabel: string;
  children: ReactNode;
  close: () => void;
  className?: string;
  descriptionId?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    initialFocusRef?.current?.focus();
    return () => {
      dialog?.close();
    };
  }, [initialFocusRef]);
  return (
    <dialog
      className={className ? `modal ${className}` : 'modal'}
      ref={ref}
      onCancel={event => {
        event.preventDefault();
        close();
      }}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <div className="modal-header">
        <h2 id={titleId}>{title}</h2>
        <button className="icon-button" onClick={close} aria-label={closeLabel}>
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  );
}
