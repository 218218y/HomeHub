import { useEffect, useRef, useState } from 'react';
import { needsAttention, type Problem, type Problems } from '../../shared/contracts/home-problems.mts';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { ProblemCard } from './problem-card.tsx';
import { problemReport } from './problem-words.ts';
import { markProblemsSeen, readProblems } from './system-client.ts';

const readEvery = 15_000;

function List({ problems }: { problems: readonly Problem[] }) {
  return (
    <ul className="problem-list">
      {problems.map(problem => (
        <ProblemCard key={problem.key} problem={problem} advise={needsAttention(problem) || problem.open} />
      ))}
    </ul>
  );
}

/** Everything that went wrong in the last thirty days, on this computer and in the schedules of the home. */
export function ProblemPanel() {
  const reading = usePolling(readProblems, readEvery);
  const section = useRef<HTMLElement>(null);
  const [message, setMessage] = useState('');
  // What marking the list as read answered is newer than the last reading.
  const [answered, setAnswered] = useState<Problems>();
  const value = answered && answered.now > (reading.value?.now ?? 0) ? answered : reading.value;
  const problems = value?.problems ?? [];
  const told = problems.filter(({ kind }) => kind !== 'fault');
  const faults = problems.filter(({ kind }) => kind === 'fault');
  const now = told.filter(problem => needsAttention(problem) || (problem.kind === 'condition' && problem.open));
  const before = told.filter(problem => !now.includes(problem));
  const loaded = value !== undefined && value !== null;
  useEffect(() => {
    if (loaded && location.hash === '#problems') section.current?.scrollIntoView({ block: 'start' });
  }, [loaded]);

  const [manual, setManual] = useState('');
  const report = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (manual) {
      report.current?.focus();
      report.current?.select();
    }
  }, [manual]);
  async function copy() {
    const text = problemReport(problems);
    setManual('');
    try {
      const policy = (document as Document & { featurePolicy?: { allowsFeature(name: string): boolean } })
        .featurePolicy;
      if (policy && !policy.allowsFeature('clipboard-write')) throw new Error('clipboard policy');
      await navigator.clipboard.writeText(text);
      setMessage('הרישום הועתק.');
    } catch {
      setManual(text);
      setMessage('להעתקה ידנית לחצו Ctrl+C או השתמשו בתפריט ההעתקה של המכשיר.');
      report.current?.select();
    }
  }
  const seen = () =>
    markProblemsSeen(value!.mark).then(
      list => {
        setAnswered(list);
        setMessage('סומן כנקרא.');
      },
      () => setMessage('הסימון לא נשמר. נסו שוב.'),
    );
  return (
    <section ref={section} id="problems" className="system-panel problem-panel" aria-labelledby="problems-title">
      <div className="panel-title">
        <h2 id="problems-title">רישום תקלות</h2>
        <div className="service-actions">
          {problems.length > 0 && (
            <button type="button" className="button" onClick={() => void copy()}>
              העתקת הרישום
            </button>
          )}
          {told.some(needsAttention) && (
            <button type="button" className="button" onClick={() => void seen()}>
              סימון שהכול נקרא
            </button>
          )}
        </div>
      </div>
      <p className="system-freshness" role="status">
        {message ||
          (!loaded
            ? reading.freshness === 'loading'
              ? 'טוען נתונים…'
              : 'הרישום אינו זמין כרגע.'
            : !told.length && 'לא נרשמו תקלות ב־30 הימים האחרונים.')}
      </p>
      {manual && (
        <textarea
          ref={report}
          readOnly
          dir="auto"
          aria-label="רישום להעתקה ידנית"
          rows={6}
          value={manual}
          onFocus={event => event.currentTarget.select()}
        />
      )}
      {now.length > 0 && <List problems={now} />}
      {before.length > 0 && (
        <details open={!now.length || undefined}>
          <summary>תקלות קודמות ({before.length})</summary>
          <List problems={before} />
        </details>
      )}
      {faults.length > 0 && (
        <details>
          <summary>רישום טכני לתיקון התוכנה ({faults.length})</summary>
          <p>תקלות פנימיות שהמערכת התגברה עליהן לבד. אין צורך לעשות דבר; הרישום נועד לאיתור מה כדאי לתקן.</p>
          <List problems={faults} />
        </details>
      )}
    </section>
  );
}
