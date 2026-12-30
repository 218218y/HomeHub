import { useEffect, useState } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import type { Ask } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, setting, type Device } from './contracts.ts';
import { endpoint, resultText } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';

const said = (seconds: number | null) =>
  seconds === null
    ? 'קורא את ההגדרה מהשקע…'
    : seconds === 0
      ? 'כרגע אין הגבלה: השקע נשאר פעיל עד שמכבים אותו.'
      : `כרגע השקע נכבה ${lengthText(Math.ceil(seconds / 60))} אחרי כל הדלקה.`;

/** How long the plug works after it is turned on. The plug keeps the setting and follows it by itself. */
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
  const [minutes, setMinutes] = useState(60);
  const [failed, setFailed] = useState(false);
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
    setFailed(false);
    if (connected)
      void api(path, setting, 'GET', undefined, stop.signal)
        .then(reply => {
          if (!stop.signal.aborted) record(reply.seconds);
        })
        .catch((cause: Error) => {
          if (stop.signal.aborted) return;
          setFailed(true);
          setNotice(cause.message, true);
        });
    return () => stop.abort();
  }, [path, connected, retry, setNotice]);
  return (
    <form
      className="run-time"
      onSubmit={async event => {
        event.preventDefault();
        if (seconds === null || (!enabled && !(await ask('לבטל כיבוי אוטומטי בשקע גם בהדלקות עתידיות?')))) return;
        const expected_seconds = seconds;
        void operation.perform(
          async () => {
            setSeconds(null);
            const reply = await api(path, setting, 'PATCH', { minutes: enabled ? minutes : 0, expected_seconds });
            record(reply.seconds);
            return reply;
          },
          reply => resultText({ result: reply.result ?? 'unverified' }),
          reply => reply.result !== 'verified',
        );
      }}
    >
      <p>ההגדרה נשמרת בשקע וחלה גם על הדלקות עתידיות, מכל מקום שמדליקים אותו.</p>
      <p className="run-time-now" role="status">
        {!connected || failed ? 'ההגדרה לא נקראה מהשקע.' : said(seconds)}
      </p>
      <fieldset disabled={!connected || !writable || seconds === null || operation.busy}>
        <label className="run-time-switch">
          כיבוי אוטומטי פעיל
          <input
            type="checkbox"
            className="switch"
            role="switch"
            checked={enabled}
            aria-checked={enabled}
            onChange={event => setEnabled(event.target.checked)}
          />
        </label>
        <RunTime
          name="דקות מהדלקה"
          max={1440}
          choices={[30, 60, 90, 120]}
          {...{ minutes, setMinutes, disabled: !enabled }}
        />
        <button className="primary">שמירה בשקע</button>
      </fieldset>
      {failed && (
        <button type="button" disabled={!connected || operation.busy} onClick={() => setRetry(retry + 1)}>
          קריאה חוזרת
        </button>
      )}
    </form>
  );
}

/** A number of minutes: the usual ones in one press, and any other by typing. */
export function RunTime({
  name,
  choices,
  max,
  minutes,
  setMinutes,
  disabled,
}: {
  name: string;
  choices: readonly number[];
  max: number;
  minutes: number;
  setMinutes: (minutes: number) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className="choice" role="group" aria-label="זמנים מוכנים">
        {choices.map(value => (
          <button
            key={value}
            type="button"
            disabled={disabled}
            aria-pressed={minutes === value}
            onClick={() => setMinutes(value)}
          >
            {lengthText(value)}
          </button>
        ))}
      </div>
      <label>
        {name}
        <input
          type="number"
          min="1"
          max={max}
          required
          disabled={disabled}
          value={minutes || ''}
          onChange={event => setMinutes(Number(event.target.value))}
        />
      </label>
    </>
  );
}
