// The question before an action that cannot be taken back, asked beside the control that started it.
import { useState } from 'react';

type Props = {
  title: string;
  name: string;
  warning: string;
  agree: string;
  /** A word to type first, for an action that erases. */
  word?: string;
  disabled: boolean;
  cancel: () => void;
  confirm: () => void;
};

const show = (box: HTMLElement | null) => {
  if (box && !box.contains(document.activeElement)) box.scrollIntoView({ block: 'nearest' });
};

export function ActionConfirm({ title, name, warning, agree, word, disabled, cancel, confirm }: Props) {
  const [typed, type] = useState('');
  return (
    <section className="camera-card-confirm" role="group" aria-label={title} ref={show}>
      <strong>
        {title} · <bdi>{name}</bdi>
      </strong>
      <p>{warning}</p>
      {word && (
        <label>
          לאישור המחיקה הקלידו {word}
          <input autoComplete="off" disabled={disabled} value={typed} onChange={e => type(e.currentTarget.value)} />
        </label>
      )}
      <div>
        <button type="button" className="button" disabled={disabled} onClick={cancel}>
          ביטול
        </button>
        <button
          type="button"
          className={word ? 'button camera-card-danger' : 'button primary'}
          disabled={disabled || (word !== undefined && typed !== word)}
          onClick={confirm}
        >
          {agree}
        </button>
      </div>
    </section>
  );
}
