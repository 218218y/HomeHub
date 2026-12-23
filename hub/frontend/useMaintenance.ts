import { useEffect, useRef, useState } from 'react';
import {
  SystemRequestError,
  newOperationId,
  operationNoticeKind,
  operationResult,
  pendingJob,
  readOperation,
  submitOperation,
  validId,
} from './system-client.ts';

const trackingKey = 'homehub.management.operations.v1';
type TrackedJob = { id: string; target: string; route?: string };
type Feedback = { message: string; kind: ReturnType<typeof operationNoticeKind>; done: boolean };

function loadTracked(): TrackedJob[] {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(trackingKey) ?? '[]');
    if (Array.isArray(data))
      return data
        .filter(
          (job): job is TrackedJob =>
            validId(job?.id) &&
            typeof job?.target === 'string' &&
            (job.route === undefined ||
              /^(?:backups(?:\/[a-f0-9]{32}\/[a-z][a-z0-9-]{0,31}\/restore)?|apps\/[a-z][a-z0-9-]{0,31}\/(?:start|stop|restart|rollback))$/.test(
                job.route,
              )),
        )
        .slice(0, 8);
  } catch {
    /* The server journal remains available when browser storage is blocked. */
  }
  return [];
}

function persist(jobs: TrackedJob[]) {
  try {
    sessionStorage.setItem(trackingKey, JSON.stringify(jobs));
  } catch {
    /* Keep tracking in memory. */
  }
}

export function useMaintenance(keyed: boolean) {
  const [tracked, setTracked] = useState(loadTracked);
  const [submitting, setSubmitting] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ReadonlyMap<string, Feedback>>(() => new Map());
  const [settledAt, setSettledAt] = useState(0);
  const awaiting = useRef(new Set<string>());
  const jobs = useRef(tracked);

  function dismiss(id: string) {
    setFeedback(current => {
      if (!current.get(id)?.done) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }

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
      const details = await Promise.all(
        tracked.map(async ({ id, route }): Promise<Feedback & { id: string; accepted?: boolean }> => {
          const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]);
          try {
            const job = await readOperation(id, signal).catch(error => {
              if (
                !route ||
                !keyed ||
                !id.startsWith('ff') ||
                !(error instanceof SystemRequestError) ||
                error.status !== 404
              )
                throw error;
              return submitOperation(route, id, signal);
            });
            return {
              id,
              message: operationResult(job),
              kind: operationNoticeKind(job),
              done: !pendingJob(job),
              accepted: Boolean(route),
            };
          } catch (error) {
            return error instanceof SystemRequestError && error.status === 404
              ? {
                  id,
                  message: 'תוצאת המשימה אינה זמינה ביומן. בדקו את מצב הרכיב.',
                  kind: 'warning',
                  done: !route || !id.startsWith('ff'),
                }
              : error instanceof SystemRequestError && error.status < 500
                ? { id, message: error.message, kind: 'warning', done: true }
                : { id, message: 'המעקב מנותק. המערכת תנסה להתחבר שוב.', kind: 'warning', done: false };
          }
        }),
      );
      if (stop.signal.aborted) return;
      setFeedback(current => new Map([...current, ...details.map(item => [item.id, item] as const)]));
      const terminal = new Set(details.filter(item => item.done).map(item => item.id));
      const accepted = new Set(details.filter(item => item.accepted).map(item => item.id));
      if (terminal.size || accepted.size) {
        if (terminal.size) setSettledAt(Date.now());
        updateJobs(
          jobs.current
            .filter(item => !terminal.has(item.id))
            .map(item => (accepted.has(item.id) ? { id: item.id, target: item.target } : item)),
        );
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
    if (awaiting.current.has(target) || jobs.current.some(job => job.target === target) || jobs.current.length >= 8)
      return;
    if (keyed) {
      const id = newOperationId();
      setFeedback(
        current => new Map([...current, [id, { message: 'ממתין לקבלת הפעולה…', kind: 'pending', done: false }]]),
      );
      updateJobs([...jobs.current, { id, target, route }]);
      return;
    }
    awaiting.current.add(target);
    setSubmitting([...awaiting.current]);
    try {
      const job = await submitOperation(route);
      updateJobs([...jobs.current, { id: job.id, target }]);
      setFeedback(
        current =>
          new Map([
            ...current,
            [job.id, { message: operationResult(job), kind: operationNoticeKind(job), done: !pendingJob(job) }],
          ]),
      );
    } catch (error) {
      const message =
        error instanceof SystemRequestError && error.status < 500
          ? error.message
          : 'קבלת הפעולה לא אומתה. בדקו את משימות התחזוקה ואת מצב הרכיב לפני ניסיון נוסף.';
      setFeedback(current => new Map([...current, [target, { message, kind: 'warning', done: true }]]));
      setSettledAt(Date.now());
    } finally {
      awaiting.current.delete(target);
      setSubmitting([...awaiting.current]);
    }
  }

  return { submit, feedback, dismiss, settledAt, busy: [...submitting, ...tracked.map(job => job.target)] };
}
