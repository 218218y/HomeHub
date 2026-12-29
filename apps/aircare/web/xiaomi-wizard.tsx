import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { DeviceDialog, useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { api, attempt, current, statuses, type Attempt } from './xiaomi-attempt.ts';
import {
  Captcha,
  EmailVerification,
  emptyPassword,
  FailedAttempt,
  Qr,
  SignIn,
  type SignInForm,
} from './xiaomi-sign-in.tsx';

const outcomes: Record<string, string> = {
  verified: 'חובר ואומת מול המטהר',
  pending: 'נשמר וממתין לאימות מקומי',
  retained: 'ההגדרות הקיימות נשמרו. המטהר מנותק כרגע.',
  identityMismatch: 'המטהר ברשת אינו תואם למכשיר בחשבון',
  authorizationUnverified: 'המטהר ענה, אך ההרשאה המקומית לא אומתה',
  vaultUnavailable: 'שמירת פרטי החיבור נכשלה',
  addressInUse: 'הכתובת משויכת למטהר אחר',
  busy: 'המטהר עסוק. אפשר לנסות שוב.',
  deviceLimit: 'רשימת המטהרים מלאה',
};
const progress: Record<string, string> = {
  emailSending: 'מבקש מ־Xiaomi לשלוח קוד למייל…',
  emailVerifying: 'מאמת את הקוד ומשלים את החיבור לחשבון…',
  starting: 'מתחבר ל־Xiaomi…',
  loading: 'קורא את רשימת המטהרים ובודק זמינות ברשת…',
  importing: 'מאמת את המטהרים שנבחרו ושומר את החיבורים…',
};
const signingIn = new Set(['starting', 'qr', 'captcha', 'email', 'emailSending', 'emailVerifying']);

export function XiaomiWizard({
  close,
  manual,
  imported,
}: {
  close: () => void;
  manual: () => void;
  imported: (id?: string) => void;
}) {
  const [form, setForm] = useState<SignInForm>({ region: 'de', method: 'password', username: '', ...emptyPassword });
  const [selected, select] = useState<string[]>([]);
  const [latest, setLatest] = useState<Attempt | null>();
  const [revision, revise] = useState(0);
  const [interrupted, setInterrupted] = useState(false);
  const observed = useRef<string | null>(null);
  const reload = (next?: Attempt | null) => {
    setLatest(next);
    revise(value => value + 1);
  };
  const operation = useOperation();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
  const load = useCallback((signal: AbortSignal) => api('', current, 'GET', undefined, signal), [revision]);
  const poll = usePolling(load, 1000);
  const flow = poll.freshness === 'current' ? poll.value?.attempt : latest;
  const reachable = poll.freshness === 'current' || latest !== undefined;
  const localOffline = poll.freshness === 'stale' || poll.freshness === 'unavailable';
  const change = (part: Partial<SignInForm>) => setForm(old => ({ ...old, ...part }));
  const perform = (action: () => Promise<void>) => {
    void operation.perform(action);
  };
  /** Every answer is of the attempt that was asked, and starts a new read, so an answer to an older read is dropped. */
  const request = (path: string, body?: Record<string, unknown>) =>
    perform(async () => {
      reload(await api(path, attempt, 'POST', body));
    });

  useEffect(() => {
    if (poll.freshness !== 'current') return;
    const id = poll.value.attempt?.id ?? null;
    if (!id && observed.current) setInterrupted(true);
    if (id) setInterrupted(false);
    observed.current = id;
  }, [poll]);

  async function disconnect() {
    const active = (await api('', current)).attempt;
    observed.current = null;
    if (active) await api(`/${active.id}`, () => undefined, 'DELETE');
    reload(null);
    change(emptyPassword);
    select([]);
    imported();
  }

  const leave = (action: () => void) => {
    if (!operation.busy)
      perform(async () => {
        await disconnect();
        action();
      });
  };
  return (
    <DeviceDialog title="הוספת מטהרים מחשבון Xiaomi" close={() => leave(close)}>
      {flow === undefined && !reachable && !localOffline && <p role="status">בודק את מצב ההתחברות…</p>}
      {localOffline && <p role="status">הדפדפן ממתין לחיבור מחדש לשירות AirCare במחשב הבית.</p>}
      {!localOffline && interrupted && flow === null && (
        <p role="status">ניסיון ההתחברות הסתיים כשהשירות חזר לפעול. התחברו מחדש.</p>
      )}
      {flow === null && !localOffline && <SignIn form={form} change={change} busy={operation.busy} start={request} />}
      {flow?.phase === 'qr' && reachable && !localOffline && (
        <Qr key={flow.id} id={flow.id} seconds={flow.seconds ?? 0} />
      )}
      {flow?.phase === 'captcha' && flow.challenge !== null && reachable && !localOffline && (
        <Captcha
          key={`${flow.id}:${flow.challenge}`}
          id={flow.id}
          challenge={flow.challenge}
          busy={operation.busy}
          submit={code => request(`/${flow.id}/captcha`, { challenge: flow.challenge, code })}
        />
      )}
      {flow?.phase === 'email' && reachable && !localOffline && (
        <EmailVerification
          key={flow.id}
          flow={flow}
          busy={operation.busy}
          send={() => request(`/${flow.id}/email/send`)}
          submit={code => request(`/${flow.id}/email/verify`, { code })}
        />
      )}
      {flow && progress[flow.phase] && (
        <p className="xiaomi-progress" role="status">
          {progress[flow.phase]} {flow.phase === 'importing' && `(${flow.results.length})`}
        </p>
      )}
      {flow?.phase === 'failed' && <FailedAttempt flow={flow} />}
      {flow && (flow.phase === 'ready' || flow.phase === 'done') && (
        <DeviceChoice
          flow={flow}
          selected={selected}
          select={select}
          busy={operation.busy}
          request={(path, body) =>
            perform(async () => {
              reload(await api(`/${flow.id}${path}`, attempt, 'POST', body));
              select([]);
            })
          }
          finish={() =>
            perform(async () => {
              await disconnect();
              imported(flow.results.find(result => result.id)?.id ?? undefined);
              close();
            })
          }
        />
      )}
      {operation.notice && <p role="alert">{operation.notice}</p>}
      <div className="xiaomi-footer">
        {flow && (
          <button disabled={operation.busy} onClick={() => perform(disconnect)}>
            {flow.phase === 'failed'
              ? 'התחברות מחדש'
              : signingIn.has(flow.phase)
                ? 'ביטול ההתחברות'
                : 'ניתוק חשבון Xiaomi'}
          </button>
        )}
        <button className="advanced" disabled={operation.busy} onClick={() => leave(manual)}>
          אפשרויות מתקדמות · הוספה ידנית
        </button>
      </div>
    </DeviceDialog>
  );
}

function DeviceChoice({
  flow,
  selected,
  select,
  busy,
  request,
  finish,
}: {
  flow: Attempt;
  selected: string[];
  select: Dispatch<SetStateAction<string[]>>;
  busy: boolean;
  request: (path: string, body?: { keys: string[] }) => void;
  finish: () => void;
}) {
  return (
    <>
      {flow.restricted && <p className="muted">לחשבון יש גישה מוגבלת לחלק מהמכשירים המשותפים.</p>}
      {flow.devices.length ? (
        <fieldset className="xiaomi-list">
          <legend>בחירת מטהרים</legend>
          {flow.devices.map(item => {
            const result = flow.results.find(row => row.key === item.key);
            const status = result
              ? outcomes[result.code]
              : !item.selectable && (item.availability === 'reachable' || item.availability === 'offline')
                ? 'אין הרשאה מקומית זמינה בחשבון'
                : statuses[item.availability];
            return (
              <label key={item.key} className="check xiaomi-device">
                <input
                  type="checkbox"
                  checked={selected.includes(item.key)}
                  disabled={busy || !item.selectable || (selected.length === 16 && !selected.includes(item.key))}
                  onChange={event => {
                    const checked = event.target.checked;
                    select(old => (checked ? [...old, item.key] : old.filter(key => key !== item.key)));
                  }}
                />
                <span>
                  <strong>{item.name}</strong>
                  {item.room && <span className="muted"> · {item.room}</span>}
                  <small>
                    <bdi>{item.model}</bdi>
                    {item.shared && ' · משותף'}
                    {item.registered && ' · נוסף בעבר'}
                  </small>
                  <small>{status ?? 'הייבוא לא הושלם'}</small>
                </span>
              </label>
            );
          })}
        </fieldset>
      ) : (
        <p>לא נמצאו מטהרים נתמכים באזור הזה. אפשר לבחור אזור אחר לאחר ניתוק החשבון.</p>
      )}
      {flow.results.length > 0 && (
        <ul className="xiaomi-results" aria-label="תוצאות הייבוא">
          {flow.results.map(item => (
            <li key={item.key}>
              <strong>{item.name}</strong> · {outcomes[item.code] ?? 'הייבוא לא הושלם'}
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button
          className="primary"
          disabled={busy || !selected.some(key => flow.devices.some(item => item.key === key && item.selectable))}
          onClick={() => request('/import', { keys: selected })}
        >
          ייבוא המטהרים שנבחרו
        </button>
        <button disabled={busy} onClick={() => request('/refresh')}>
          רענון רשימה
        </button>
        {flow.phase === 'done' && (
          <button disabled={busy} onClick={finish}>
            סיום ומעבר למטהרים
          </button>
        )}
      </div>
    </>
  );
}
