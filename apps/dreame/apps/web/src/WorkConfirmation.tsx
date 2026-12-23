import { useId, useRef } from 'react';
import { Play, Square, TriangleAlert } from 'lucide-react';
import { Modal } from './Modal';

/** A non-destructive choice is the explicit initial focus; no implicit submit. */
export function WorkConfirmation({
  title,
  description,
  target,
  targetLabel,
  keepLabel,
  keepHint,
  closeLabel,
  confirmLabel,
  disabled,
  close,
  confirm,
}: {
  title: string;
  description: string;
  target?: string;
  targetLabel: string;
  keepLabel: string;
  keepHint: string;
  closeLabel: string;
  confirmLabel: string;
  disabled: boolean;
  close: () => void;
  confirm: () => void;
}) {
  const descriptionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      title={title}
      closeLabel={closeLabel}
      close={close}
      className="work-confirm-modal"
      descriptionId={descriptionId}
      initialFocusRef={keepRef}
    >
      <div className="work-confirm-message">
        <span className="work-confirm-symbol" aria-hidden="true">
          <TriangleAlert size={23} />
        </span>
        <p id={descriptionId}>{description}</p>
      </div>
      {target && (
        <div className="work-confirm-target">
          <span>{targetLabel}</span>
          <strong>{target}</strong>
        </div>
      )}
      <div className="work-confirm-actions">
        <button type="button" ref={keepRef} className="work-keep" onClick={close}>
          <Play size={19} aria-hidden="true" />
          <span>{keepLabel}</span>
        </button>
        <p className="work-keep-hint">{keepHint}</p>
        <button type="button" className="work-interrupt" disabled={disabled} onClick={confirm}>
          <Square size={16} aria-hidden="true" />
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
