import { useRef, useState } from 'react';
import { needsAttention, type Problems } from '../../shared/contracts/home-problems.mts';
import { Icon, IconAsset } from '../../shared/ui/react/Icon.tsx';
import { ProblemCard } from './problem-card.tsx';
import { usePageVisible, useSeenReading } from './shortcut-reading.ts';
import { markProblemsSeen, readProblems } from './system-client.ts';

const readEvery = 60_000;

/** A sign at the top of the home page, only while something went wrong that nobody has read of yet. */
export function HomeProblems({ iconAsset = '/assets/icons.svg' }: { iconAsset?: string }) {
  const { value } = useSeenReading(readProblems, readEvery, 8000, 'problems', usePageVisible());
  const dialog = useRef<HTMLDialogElement>(null);
  const [read, setRead] = useState(-1);
  // The list stays as it was opened, and does not change under the eyes of whoever reads it.
  const [shown, setShown] = useState<Problems>();
  const [failed, setFailed] = useState(false);
  const waiting = value?.problems.filter(problem => needsAttention(problem) && problem.mark > read) ?? [];
  const list = shown?.problems.filter(problem => needsAttention(problem) && problem.mark > read) ?? [];

  const open = () => {
    setShown(value);
    setFailed(false);
    dialog.current?.showModal();
  };
  async function seen() {
    try {
      await markProblemsSeen(shown!.mark);
      dialog.current?.close();
      setRead(shown!.mark);
    } catch {
      setFailed(true);
    }
  }
  const label = waiting.length === 1 ? 'התראה אחת' : `${waiting.length} התראות`;
  return (
    <IconAsset.Provider value={iconAsset}>
      {waiting.length > 0 && (
        <button type="button" className="icon-button home-alert" aria-label={label} title={label} onClick={open}>
          <Icon name="warning" />
          {waiting.length > 1 && <span aria-hidden="true">{waiting.length}</span>}
        </button>
      )}
      <dialog ref={dialog} className="problem-dialog" aria-label="מה דורש תשומת לב">
        <header>
          <h2>מה דורש תשומת לב</h2>
          <button type="button" className="icon-button" aria-label="סגירה" onClick={() => dialog.current?.close()}>
            <Icon name="close" />
          </button>
        </header>
        <ul className="problem-list">
          {list.map(problem => (
            <ProblemCard key={problem.key} problem={problem} advise />
          ))}
        </ul>
        {failed && <p role="alert">הסימון לא נשמר. נסו שוב.</p>}
        <footer>
          <a href="/manage/#problems">רישום התקלות המלא</a>
          <button type="button" className="button primary" onClick={() => void seen()}>
            קראתי
          </button>
        </footer>
      </dialog>
    </IconAsset.Provider>
  );
}
