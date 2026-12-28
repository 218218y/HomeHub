import { useEffect, useState } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import type { Ask } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, results, setting, type Device } from './contracts.ts';
import { endpoint } from './format.ts';

export function AutoShutdown({
  device,
  connected,
  writable,
  operation,
  ask,
}: {
  device: Device;
  connected: boolean;
  writable: boolean;
  operation: ReturnType<typeof useOperation>;
  ask: Ask;
}) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [minutes, setMinutes] = useState(61);
  const [retry, setRetry] = useState(0);
  const { setNotice } = operation;
  const path = endpoint(device, 'auto-shutdown');
  function record(value: number | null) {
    setSeconds(value);
    setEnabled(Boolean(value));
    if (value) setMinutes(Math.ceil(value / 60));
  }
  useEffect(() => {
    const stop = new AbortController();
    setSeconds(null);
    if (connected)
      void api(path, setting, 'GET', undefined, stop.signal)
        .then(reply => {
          if (!stop.signal.aborted) record(reply.seconds);
        })
        .catch((cause: Error) => {
          if (!stop.signal.aborted) setNotice(cause.message, true);
        });
    return () => stop.abort();
  }, [path, connected, retry, setNotice]);
  return (
    <form
      className="fields"
      onSubmit={async e => {
        e.preventDefault();
        if (seconds === null || (!enabled && !(await ask('לבטל כיבוי אוטומטי בשקע גם בהדלקות עתידיות?')))) return;
        const expected_seconds = seconds;
        void operation.perform(
          async () => {
            setSeconds(null);
            const reply = await api(path, setting, 'PATCH', { minutes: enabled ? minutes : 0, expected_seconds });
            record(reply.seconds);
            return reply;
          },
          reply => results[reply.result ?? 'unverified'] ?? reply.result ?? '',
          reply => reply.result !== 'verified',
        );
      }}
    >
      <p>ההגדרה נשמרת בשקע וחלה גם על הדלקות עתידיות.</p>
      <p role="status">
        {seconds === null
          ? 'מצב הכיבוי טרם נקרא'
          : seconds === 0
            ? 'ללא הגבלת זמן'
            : `מוגדר בשקע · ${Math.floor(seconds / 60)} דקות ו־${seconds % 60} שניות`}
      </p>
      <fieldset disabled={!connected || !writable || seconds === null || operation.busy} className="fields">
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          כיבוי אוטומטי פעיל
        </label>
        <label>
          דקות מהדלקה
          <input
            disabled={!enabled}
            type="number"
            min="1"
            max="1440"
            required
            value={minutes}
            onChange={e => setMinutes(Number(e.target.value))}
          />
        </label>
        <div className="schedule-actions">
          {[61, 90, 120].map(value => (
            <button key={value} disabled={!enabled} type="button" onClick={() => setMinutes(value)}>
              {value} דק׳
            </button>
          ))}
          <button className="primary">שמירה בשקע</button>
        </div>
      </fieldset>
      <button type="button" disabled={!connected || operation.busy} onClick={() => setRetry(retry + 1)}>
        רענון
      </button>
    </form>
  );
}
