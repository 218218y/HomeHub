import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export function Modal({ title, closeLabel, children, close, className }: {
  title: string; closeLabel: string; children: ReactNode; close: () => void; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog className={className ? `modal ${className}` : "modal"} ref={ref} onCancel={event => { event.preventDefault(); close(); }} aria-labelledby={titleId}>
    <div className="modal-header">
      <h2 id={titleId}>{title}</h2>
      <button className="icon-button" onClick={close} aria-label={closeLabel}><X size={19}/></button>
    </div>
    {children}
  </dialog>;
}
