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
type Followed = Feedback & { id: string; accepted?: boolean };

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

/**
 * What is known of one job. A request that the journal does not name is sent again under its own ID, which Platform
 * runs once at most. A job that was already accepted and is gone from the journal has an unknown result.
 */
async function findJob({ id, route }: TrackedJob, signal: AbortSignal) {
  try {
    return await readOperation(id, signal);
  } catch (error) {
    if (!(error instanceof SystemRequestError) || error.status !== 404) throw error;
  }
  return route ? submitOperation(route, id, signal) : null;
}

async function follow(tracked: TrackedJob, signal: AbortSignal): Promise<Followed> {
  const { id, route } = tracked;
  try {
    const job = await findJob(tracked, signal);
    if (!job)
      return {
        id,
        message: 'תוצאת המשימה אינה זמינה ביומן. בדקו את מצב הרכיב.',
        kind: 'warning',
        done: true,
      };
    return {
      id,
      message: operationResult(job),
      kind: operationNoticeKind(job),
      done: !pendingJob(job),
      accepted: Boolean(route),
    };
  } catch (error) {
    return error instanceof SystemRequestError && error.status < 500
      ? { id, message: error.message, kind: 'warning', done: true }
      : { id, message: 'המעקב מנותק. המערכת תנסה להתחבר שוב.', kind: 'warning', done: false };
  }
}

export function useMaintenance() {
  const [tracked, setTracked] = useState(loadTracked);
  const [feedback, setFeedback] = useState<ReadonlyMap<string, Feedback>>(() => new Map());
  const [settledAt, setSettledAt] = useState(0);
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
        tracked.map(job => follow(job, AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]))),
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
  }, [tracked]);

  function submit(route: string, target: string) {
    if (jobs.current.some(job => job.target === target) || jobs.current.length >= 8) return;
    const id = newOperationId();
    setFeedback(
      current => new Map([...current, [id, { message: 'ממתין לקבלת הפעולה…', kind: 'pending', done: false }]]),
    );
    updateJobs([...jobs.current, { id, target, route }]);
  }

  return { submit, feedback, dismiss, settledAt, busy: tracked.map(job => job.target) };
}
