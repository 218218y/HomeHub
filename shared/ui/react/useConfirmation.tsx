import { useRef, useState } from 'react';

export type Ask = (question: string) => Promise<boolean>;
export type ConfirmationLabels = { title: string; confirm: string; cancel: string };

const hebrew: ConfirmationLabels = { title: 'אישור פעולה', confirm: 'אישור', cancel: 'ביטול' };

/**
 * Asks before an action that is hard to undo. The question is part of the page, because a browser
 * suppresses its own confirm() inside the frame of the cloud site. Unlike confirm(), it leaves the
 * page running: a caller whose action depends on live state checks that state again after the answer.
 * An application with more than one language passes the labels.
 */
export function useConfirmation(labels = hebrew) {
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
      aria-label={labels.title}
      onClose={event => {
        // React also reports it to a window that holds the question, and that window stays open.
        event.stopPropagation();
        answer.current?.(event.currentTarget.returnValue === 'confirm');
      }}
      onCancel={event => event.stopPropagation()}
    >
      <form method="dialog">
        <p>{question}</p>
        <div className="confirmation-actions">
          <button className="button primary" value="confirm">
            {labels.confirm}
          </button>
          <button className="button" value="cancel">
            {labels.cancel}
          </button>
        </div>
      </form>
    </dialog>
  );
  return { ask, confirmation };
}
