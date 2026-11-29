import { useEffect, useRef, useState } from 'react';
import { SystemRequestError, operationResult, pendingJob, readOperation, submitOperation, validId } from './system-client.ts';

const trackingKey = 'homehub.management.operations.v1';
type TrackedJob = { id: string; target: string };

function loadTracked(): TrackedJob[] {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(trackingKey) ?? '[]');
    if (Array.isArray(data)) return data.filter((job): job is TrackedJob =>
      validId(job?.id) && typeof job?.target === 'string').slice(0, 8);
  } catch { /* The server journal remains available when browser storage is blocked. */ }
  return [];
}

function persist(jobs: TrackedJob[]) {
  try { sessionStorage.setItem(trackingKey, JSON.stringify(jobs)); }
  catch { /* Keep tracking in memory. */ }
}

export function useMaintenance() {
  const [tracked, setTracked] = useState(loadTracked);
  const [submitting, setSubmitting] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [settledAt, setSettledAt] = useState(0);
  const awaiting = useRef(new Set<string>());

  // Persist the accepted ID independently of the operation list, which can be unavailable or truncated.
  function track(job: TrackedJob) {
    setTracked(current => current.some(item => item.id === job.id) ? current : [...current, job]);
  }
  useEffect(() => { persist(tracked); }, [tracked]);

  useEffect(() => {
    if (!tracked.length) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      const details = await Promise.all(tracked.map(async ({ id }) => {
        try {
          const job = await readOperation(id, AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
          return { id, message: operationResult(job), done: !pendingJob(job) };
        } catch (error) {
          return error instanceof SystemRequestError && error.status === 404
            ? { id, message: 'תוצאת המשימה אינה זמינה ביומן. בדקו את מצב הרכיב.', done: true }
            : { id, message: 'המעקב מנותק. המערכת תנסה להתחבר שוב.', done: false };
        }
      }));
      if (stop.signal.aborted) return;
      setFeedback(current => new Map([...current, ...details.map(({ id, message }) => [id, message] as const)]));
      const terminal = new Set(details.filter(item => item.done).map(item => item.id));
      if (terminal.size) {
        setSettledAt(Date.now());
        setTracked(current => current.filter(item => !terminal.has(item.id)));
      } else {
        timer = setTimeout(check, 1500);
      }
    }
    void check();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [tracked]);

  async function submit(route: string, target: string) {
    if (awaiting.current.has(target)) return;
    awaiting.current.add(target);
    setSubmitting([...awaiting.current]);
    setFeedback(new Map());
    try {
      const job = await submitOperation(route);
      track({ id: job.id, target });
      setFeedback(current => new Map([...current, [job.id, operationResult(job)]]));
    } catch (error) {
      const message = error instanceof SystemRequestError && error.status < 500 ? error.message :
        'קבלת הפעולה לא אומתה. בדקו את משימות התחזוקה ואת מצב הרכיב לפני ניסיון נוסף.';
      setFeedback(current => new Map([...current, [target, message]]));
      setSettledAt(Date.now());
    } finally {
      awaiting.current.delete(target);
      setSubmitting([...awaiting.current]);
    }
  }

  return { submit, feedback, settledAt, busy: [...submitting, ...tracked.map(job => job.target)] };
}
