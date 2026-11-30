import { useEffect, useRef, useState } from 'react';
import { SystemRequestError, newOperationId, operationResult, pendingJob, readOperation, submitOperation, validId } from './system-client.ts';

const trackingKey = 'homehub.management.operations.v1';
type TrackedJob = { id: string; target: string; route?: string };

function loadTracked(): TrackedJob[] {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(trackingKey) ?? '[]');
    if (Array.isArray(data)) return data.filter((job): job is TrackedJob =>
      validId(job?.id) && typeof job?.target === 'string' && (job.route === undefined ||
        /^(?:backups(?:\/[a-f0-9]{32}\/(?:camera|dreame|climate|lighting|switcher)\/restore)?|apps\/(?:camera|dreame|climate|lighting|switcher)\/(?:start|stop|restart|rollback))$/.test(job.route))).slice(0, 8);
  } catch { /* The server journal remains available when browser storage is blocked. */ }
  return [];
}

function persist(jobs: TrackedJob[]) {
  try { sessionStorage.setItem(trackingKey, JSON.stringify(jobs)); }
  catch { /* Keep tracking in memory. */ }
}

export function useMaintenance(keyed: boolean) {
  const [tracked, setTracked] = useState(loadTracked);
  const [submitting, setSubmitting] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [settledAt, setSettledAt] = useState(0);
  const awaiting = useRef(new Set<string>());
  const jobs = useRef(tracked);

  function updateJobs(next: TrackedJob[]) {
    jobs.current = next;
    persist(next);
    setTracked(next);
  }

  useEffect(() => {
    if (!tracked.length) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      const details = await Promise.all(tracked.map(async ({ id, route }) => {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]);
        try {
          const job = await readOperation(id, signal).catch(error => {
            if (!route || !keyed || !id.startsWith('ff') || !(error instanceof SystemRequestError) || error.status !== 404) throw error;
            return submitOperation(route, id, signal);
          });
          return { id, message: operationResult(job), done: !pendingJob(job), accepted: Boolean(route) };
        } catch (error) {
          return error instanceof SystemRequestError && error.status === 404
            ? { id, message: 'תוצאת המשימה אינה זמינה ביומן. בדקו את מצב הרכיב.', done: !route || !id.startsWith('ff') }
            : error instanceof SystemRequestError && error.status < 500
            ? { id, message: error.message, done: true }
            : { id, message: 'המעקב מנותק. המערכת תנסה להתחבר שוב.', done: false };
        }
      }));
      if (stop.signal.aborted) return;
      setFeedback(current => new Map([...current, ...details.map(({ id, message }) => [id, message] as const)]));
      const terminal = new Set(details.filter(item => item.done).map(item => item.id));
      const accepted = new Set(details.filter(item => item.accepted).map(item => item.id));
      if (terminal.size || accepted.size) {
        if (terminal.size) setSettledAt(Date.now());
        updateJobs(jobs.current.filter(item => !terminal.has(item.id)).map(item =>
          accepted.has(item.id) ? { id: item.id, target: item.target } : item));
      } else {
        timer = setTimeout(check, 1500);
      }
    }
    void check();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [tracked, keyed]);

  async function submit(route: string, target: string) {
    if (awaiting.current.has(target) || jobs.current.some(job => job.target === target) || jobs.current.length >= 8) return;
    if (keyed) {
      const id = newOperationId();
      setFeedback(current => new Map([...current, [id, 'ממתין לקבלת הפעולה…']]));
      updateJobs([...jobs.current, { id, target, route }]);
      return;
    }
    awaiting.current.add(target);
    setSubmitting([...awaiting.current]);
    setFeedback(new Map());
    try {
      const job = await submitOperation(route);
      updateJobs([...jobs.current, { id: job.id, target }]);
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
