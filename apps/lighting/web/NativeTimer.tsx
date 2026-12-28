import { useEffect, useRef, useState } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { api, timer } from './contracts.ts';
import type { Timer } from './contracts.ts';

export function NativeTimer({
  id,
  enabled,
  writable,
  operation,
}: {
  id: string;
  enabled: boolean;
  writable: boolean;
  operation: ReturnType<typeof useOperation>;
}) {
  const [deadline, setDeadline] = useState<number | null>();
  const [now, setNow] = useState(() => performance.now());
  const revision = useRef(0);
  const writing = useRef(false);
  const resumeAfterWrite = useRef<(() => void) | undefined>(undefined);
  function observe(reply: Timer) {
    const observed = performance.now();
    setNow(observed);
    setDeadline(!reply.verified ? undefined : reply.timers[0] ? observed + reply.timers[0].delay * 60_000 : null);
  }
  useEffect(() => {
    setDeadline(undefined);
    if (!enabled) return;
    let request: AbortController | undefined;
    function refresh() {
      if (document.hidden) return;
      if (writing.current) {
        resumeAfterWrite.current = refresh;
        return;
      }
      request?.abort();
      request = new AbortController();
      const reading = ++revision.current;
      void api('/devices/' + id + '/timer', timer, 'GET', undefined, request.signal)
        .then(reply => {
          if (reading === revision.current) observe(reply);
        })
        .catch(() => {
          if (reading === revision.current) setDeadline(undefined);
        });
    }
    let offset = Date.now() - performance.now();
    function resume() {
      offset = Date.now() - performance.now();
      ++revision.current;
      request?.abort();
      setDeadline(undefined);
      refresh();
    }
    refresh();
    const poll = setInterval(refresh, 60_000);
    const tick = setInterval(() => {
      const current = performance.now();
      // A suspended monotonic clock and a wall-clock correction both require a device read.
      if (Math.abs(Date.now() - current - offset) > 2000) resume();
      else setNow(current);
    }, 1000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the cleanup must raise its newest value.
      ++revision.current;
      resumeAfterWrite.current = undefined;
      request?.abort();
      clearInterval(poll);
      clearInterval(tick);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }, [id, enabled]);
  function readOrSet(minutes?: number | null) {
    void operation.perform(
      async () => {
        const command = ++revision.current;
        writing.current = true;
        setDeadline(undefined);
        try {
          const reply = await api(
            '/devices/' + id + '/timer',
            timer,
            minutes === undefined ? 'GET' : 'POST',
            minutes === undefined ? undefined : { minutes },
          );
          if (command === revision.current) observe(reply);
          return reply;
        } finally {
          writing.current = false;
          const resume = resumeAfterWrite.current;
          resumeAfterWrite.current = undefined;
          resume?.();
        }
      },
      reply => (reply.verified ? 'מצב הטיימר נקרא מההתקן' : 'הטיימר המבוקש טרם אומת'),
      reply => !reply.verified,
    );
  }
  const remaining = deadline ? Math.ceil((deadline - now) / 60_000) : 0;
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        readOrSet(Number(new FormData(event.currentTarget).get('minutes')));
      }}
    >
      <p role="status">
        {!enabled
          ? 'הטיימר בהתקן אינו זמין'
          : deadline === undefined
            ? 'מצב הטיימר טרם נקרא'
            : deadline === null
              ? 'אין טיימר כיבוי בהתקן'
              : remaining > 0
                ? 'כ־' + remaining + ' דקות לטיימר בהתקן'
                : 'מועד הכיבוי המשוער הגיע · נדרשת קריאה'}
      </p>
      <fieldset disabled={!enabled || operation.busy}>
        <label>
          טיימר כיבוי פנימי בדקות
          <input type="number" name="minutes" min="1" max="60" defaultValue="30" required disabled={!writable} />
        </label>
        <div className="actions">
          <button className="primary" disabled={!writable}>
            הפעל טיימר
          </button>
          <button type="button" disabled={!writable} onClick={() => readOrSet(null)}>
            בטל טיימר
          </button>
          <button type="button" onClick={() => readOrSet()}>
            בדיקת טיימר
          </button>
        </div>
      </fieldset>
    </form>
  );
}
