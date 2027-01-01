import type { Problem } from '../../shared/contracts/home-problems.mts';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { problemTimes, problemWords } from './problem-words.ts';
import { appIcons, outcomeWords } from './rule-words.ts';

const icons: Readonly<Record<string, string>> = appIcons;

/** One thing that went wrong: what it was, when, in which devices, and what can be done. */
export function ProblemCard({ problem, advise = false }: { problem: Problem; advise?: boolean }) {
  const { app, kind, steps, amount } = problem;
  const { title, text, advice } = problemWords(problem);
  return (
    <li className="problem" data-kind={kind} data-open={(kind !== 'fault' && problem.open) || undefined}>
      <Icon name={icons[app] ?? (kind === 'schedule' ? 'calendar' : 'settings')} />
      <div>
        <strong>{title}</strong>
        <p>
          {text}
          {amount !== undefined && ` ההפרש: ${amount} שניות.`}
        </p>
        {steps.length > 0 && (
          <ul>
            {steps.map(({ name, code }, index) => (
              <li key={index}>
                <bdi>{name}</bdi>: {outcomeWords[code] ?? code}
              </li>
            ))}
          </ul>
        )}
        {advise && advice && <p className="problem-advice">{advice}</p>}
        <small>{problemTimes(problem)}</small>
      </div>
    </li>
  );
}
