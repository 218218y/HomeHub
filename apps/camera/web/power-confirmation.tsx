// Asks before a camera is turned on or off. Native confirm() is suppressed in a cross-origin sandboxed frame, so
// the question is part of the page, locally and through the gateway.
import { createRef, type RefObject } from 'react';
import { mountView } from './mounted-view.tsx';

export function mountPowerConfirmation(element: HTMLElement) {
  const dialog = createRef<HTMLDialogElement>();
  let answer: ((agreed: boolean) => void) | undefined;
  const { update } = mountView(element, PowerConfirmation, {
    dialog,
    message: '',
    answered(agreed) {
      answer?.(agreed);
      answer = undefined;
    },
  });
  return {
    /** Whether the person agreed. A question that is still open is not replaced by another. */
    async ask(message: string) {
      const question = dialog.current;
      if (!question || question.open || answer) return false;
      update({ message });
      question.returnValue = '';
      question.showModal();
      question.querySelector<HTMLElement>('[value="cancel"]')?.focus();
      return new Promise<boolean>(resolve => {
        answer = resolve;
      });
    },
    close: () => dialog.current?.close('cancel'),
  };
}

function PowerConfirmation({
  dialog,
  message,
  answered,
}: {
  dialog: RefObject<HTMLDialogElement | null>;
  message: string;
  answered: (agreed: boolean) => void;
}) {
  return (
    <dialog
      ref={dialog}
      className="camera-edit"
      id="camera-power-confirm"
      aria-labelledby="camera-power-heading"
      aria-describedby="camera-power-message"
      onClose={event => answered(event.currentTarget.returnValue === 'confirm')}
    >
      <form method="dialog">
        <h2 id="camera-power-heading">שינוי מצב המצלמה</h2>
        <p id="camera-power-message">{message}</p>
        <div className="camera-edit-actions">
          <button type="submit" className="button primary" value="confirm">
            אישור
          </button>
          <button type="submit" className="button" value="cancel">
            ביטול
          </button>
        </div>
      </form>
    </dialog>
  );
}
