import { useEffect, useState } from 'react';
import { civil } from '../../shared/contracts/home-rules.mts';
import { dateWords, outcomeWords, stepWords } from './rule-words.ts';
import { readRuns, type RuleRun } from './rules-client.ts';

const places = { this: 'המחשב הזה', home: 'מחשב הבית', other: 'מחשב אחר' };
const states = {
  running: 'בביצוע, או שהתוצאה לא התקבלה',
  done: '',
  skipped: 'לא בוצע, כי התנאי לא התקיים',
  unreachable: 'לא בוצע, כי המכשירים לא היו זמינים לאף מחשב',
};

/** What the rules did. It is read only while somebody looks. */
export function RunLog() {
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<RuleRun[] | 'silent'>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const read = () =>
      document.hidden ||
      void readRuns(controller.signal).then(setRuns, () => {
        if (!controller.signal.aborted) setRuns(old => (Array.isArray(old) ? old : 'silent'));
      });
    read();
    const timer = window.setInterval(read, 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [open]);
  return (
    <details className="plan-runs" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>ביצועים אחרונים של הכללים</summary>
      {!Array.isArray(runs) ? (
        <p role="status">{runs === 'silent' ? 'היומן לא התקבל כרגע.' : 'קורא את היומן…'}</p>
      ) : !runs.length ? (
        <p>עדיין לא הופעל אף כלל. תזמון שנשמר ביישום עצמו מופיע ביומן של אותו יישום.</p>
      ) : (
        <ol>
          {runs.map(({ rule, at, name, state, steps, outcomes, place }) => (
            <li key={rule + '/' + at}>
              <bdi>{civil(at).time}</bdi>
              <span>
                <strong>{name}</strong>
                <small>
                  {dateWords(civil(at).date)} · {places[place]}
                </small>
                {state === 'done' ? (
                  steps.map((step, index) => (
                    <small
                      key={index}
                      data-problem={['verified', 'sent'].includes(outcomes?.[index] ?? '') ? undefined : ''}
                    >
                      {step.name}: {stepWords(step.app, step.set)} · {outcomeWords[outcomes?.[index] ?? 'unconfirmed']}
                    </small>
                  ))
                ) : (
                  <small data-problem="">{states[state]}</small>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
