import { useRef, useState } from 'react';

export type Ask = (question: string) => Promise<boolean>;

/**
 * Asks before an action that is hard to undo. The question is part of the page, because a browser
 * suppresses its own confirm() inside the frame of the cloud site.
 */
export function useConfirmation() {
  const dialog = useRef<HTMLDialogElement>(null);
  const answer = useRef<(agreed: boolean) => void>(undefined);
  const [question, setQuestion] = useState('');

  const ask: Ask = text => {
    const element = dialog.current;
    if (!element || element.open) return Promise.resolve(false);
    setQuestion(text);
    element.returnValue = '';
    element.showModal();
    element.querySelector<HTMLElement>('[value="cancel"]')?.focus();
    return new Promise(resolve => {
      answer.current = resolve;
    });
  };
  const confirmation = (
    <dialog
      ref={dialog}
      className="confirmation"
      aria-label="אישור פעולה"
      onClose={event => answer.current?.(event.currentTarget.returnValue === 'confirm')}
    >
      <form method="dialog">
        <p>{question}</p>
        <div className="confirmation-actions">
          <button className="button primary" value="confirm">
            אישור
          </button>
          <button className="button" value="cancel">
            ביטול
          </button>
        </div>
      </form>
    </dialog>
  );
  return { ask, confirmation };
}
