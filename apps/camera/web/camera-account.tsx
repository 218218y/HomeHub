import { useLayoutEffect, useRef, type FormEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { readJson } from '../../../shared/ui/bounded-json.js';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';

const regions = { de: 'אירופה', cn: 'סין', sg: 'סינגפור', i2: 'הודו', ru: 'רוסיה', us: 'ארצות הברית' };
const savedId = /^[a-f0-9]{64}$/;
const actionsHeader = { 'X-Camera-Action': 'xiaomi-account' };
const retryMessage = 'Xiaomi לא השלים את האימות. בדקו את הנתונים ונסו שוב.';
const unavailableMessage = 'לא ניתן לקרוא כרגע את חשבונות Xiaomi השמורים ב־Windows.';
const actionMessage = 'הפעולה לא הושלמה. אפשר לנסות שוב בעוד רגע.';

// A reply that is missing, oversized or not an object is no answer; it is never read as data.
async function reply(response: Response, signal: AbortSignal) {
  const value = await readJson(response, AbortSignal.any([signal, AbortSignal.timeout(22000)]), 256 * 1024, true);
  if (value === null || typeof value !== 'object') throw new Error(actionMessage);
  return value;
}

type Saved = {
  id: string;
  region: string;
  suffix?: string;
  state?: string;
  lastComplete?: string;
  missingChannels?: number;
};
type Accounts = { accounts: number; saved?: Saved[] };
type Enrollment =
  { state: 'connected' } | { state: 'verify'; key: string } | { state: 'captcha'; key: string; image: string };
type Discovery = {
  error?: string;
  refreshedAccounts: number;
  configuredAccounts: number;
  discoveredDevices: number;
  matchedChannels: number;
  completeness: string;
};
type Operation = 'preview' | 'import' | 'refresh' | 'remove';
type State = {
  busy: boolean;
  status: string;
  accounts?: number | undefined;
  saved: Saved[];
  selected: string;
  importReady: boolean;
  phase?: 'signin' | 'verify' | 'captcha' | undefined;
  image?: string | undefined;
};
type Session = { state: State; signal: AbortSignal; key?: string | undefined };

function accountLabel(account: Saved, index: number) {
  const region = Object.hasOwn(regions, account.region)
    ? regions[account.region as keyof typeof regions]
    : account.region;
  return region + ' · ' + (account.suffix || index + 1);
}

function accountStatus(account?: Saved) {
  if (!account) return '';
  const labels = new Map([
    ['complete', 'הרשימה אומתה'],
    ['partial', 'הרשימה חלקית'],
    ['authRequired', 'נדרשת כניסה מחדש'],
    ['timedOut', 'פג הזמן לרענון'],
    ['unavailable', 'הרענון לא הצליח'],
  ]);
  const details = [labels.get(account.state ?? '') ?? 'ממתין לרענון מלא'];
  if (account.lastComplete) details.push('אימות מלא אחרון ' + new Date(account.lastComplete).toLocaleString('he-IL'));
  if (account.missingChannels) details.push('ערוצים שנשמרו וחסרים ברשימה: ' + account.missingChannels);
  return details.join(' · ');
}

type AccountActions = {
  close: () => void;
  run: (action: Operation) => void;
  select: (id: string) => void;
  start: () => void;
  signIn: (action: 'start' | 'answer', fields: Record<string, FormDataEntryValue>) => void;
};

function AccountDialog({
  dialog,
  state,
  actions,
}: {
  dialog: RefObject<HTMLDialogElement | null>;
  state?: State | undefined;
  actions: AccountActions;
}) {
  const username = useRef<HTMLInputElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const { ask, confirmation } = useConfirmation();
  useLayoutEffect(() => {
    if (state?.busy) return;
    if (state?.phase === 'signin') username.current?.focus();
    if (state?.phase === 'verify' || state?.phase === 'captcha') code.current?.focus();
  }, [state?.busy, state?.phase]);
  if (!state)
    return <dialog ref={dialog} className="camera-edit" id="xiaomi-account" aria-labelledby="xiaomi-account-heading" />;
  const blocked = state.busy || state.phase === 'captcha' || state.phase === 'verify';
  function submit(event: FormEvent<HTMLFormElement>, action: 'start' | 'answer') {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    event.currentTarget.reset();
    actions.signIn(action, fields);
  }
  async function remove({ saved, selected }: State) {
    const index = saved.findIndex(item => item.id === selected);
    const account = saved[index];
    if (
      account &&
      (await ask(
        'לנתק את חשבון Xiaomi השמור ב־HomeHub (' +
          accountLabel(account, index) +
          ')? השידורים הישירים של החשבון ייסגרו.',
      ))
    )
      actions.run('remove');
  }
  return (
    <dialog
      ref={dialog}
      className="camera-edit"
      id="xiaomi-account"
      aria-labelledby="xiaomi-account-heading"
      onCancel={event => {
        event.preventDefault();
        actions.close();
      }}
    >
      <h2 id="xiaomi-account-heading">חשבון Xiaomi</h2>
      <p id="xiaomi-account-status" role="status">
        {state.status}
      </p>
      <div className="camera-account-actions">
        <button
          type="button"
          className="button"
          id="xiaomi-account-preview"
          disabled={blocked}
          hidden={!!state.accounts}
          onClick={() => actions.run('preview')}
        >
          בדיקת החשבון שהוגדר ל־Camera
        </button>
        <button
          type="button"
          className="button"
          id="xiaomi-account-import"
          disabled={blocked}
          hidden={!state.importReady}
          onClick={() => actions.run('import')}
        >
          ייבוא מוגן של החשבון
        </button>
        <button
          type="button"
          className="button"
          id="xiaomi-account-refresh"
          disabled={blocked || !state.selected}
          hidden={!state.accounts}
          onClick={() => actions.run('refresh')}
        >
          רענון החשבון שנבחר
        </button>
        <button type="button" className="button" id="xiaomi-signin-open" disabled={blocked} onClick={actions.start}>
          כניסה לחשבון או אימות מחדש
        </button>
      </div>
      <form
        id="xiaomi-saved-accounts"
        hidden={!state.saved.length}
        onSubmit={event => {
          event.preventDefault();
          void remove(state);
        }}
      >
        <label>
          חשבון שמור ב־HomeHub
          <select
            name="account"
            required
            disabled={blocked}
            value={state.selected}
            onChange={event => actions.select(event.currentTarget.value)}
          >
            {state.saved.map((account, index) => (
              <option key={account.id} value={account.id}>
                {accountLabel(account, index)}
              </option>
            ))}
          </select>
        </label>
        <p id="xiaomi-saved-status" role="status">
          {accountStatus(state.saved.find(item => item.id === state.selected))}
        </p>
        <button type="submit" className="button" id="xiaomi-account-remove" disabled={blocked || !state.selected}>
          נתק חשבון שמור
        </button>
      </form>
      {state.phase === 'signin' && (
        <form id="xiaomi-signin" onSubmit={event => submit(event, 'start')}>
          <label>
            אזור בחשבון
            <select name="region" defaultValue="de" disabled={state.busy}>
              {Object.entries(regions).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            משתמש Xiaomi{' '}
            <input
              ref={username}
              name="username"
              autoComplete="username"
              maxLength={254}
              required
              disabled={state.busy}
            />
          </label>
          <label>
            סיסמה{' '}
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={256}
              required
              disabled={state.busy}
            />
          </label>
          <button type="submit" className="button" disabled={state.busy}>
            התחבר
          </button>
        </form>
      )}
      {(state.phase === 'captcha' || state.phase === 'verify') && (
        <form id="xiaomi-confirm" onSubmit={event => submit(event, 'answer')}>
          {state.image && <img id="xiaomi-captcha" alt="תמונת אימות של Xiaomi" src={state.image} />}
          <label>
            קוד האימות{' '}
            <input ref={code} name="code" autoComplete="one-time-code" maxLength={16} required disabled={state.busy} />
          </label>
          <button type="submit" className="button" disabled={state.busy}>
            אמת
          </button>
        </form>
      )}
      <button type="button" className="button" onClick={actions.close}>
        סגור
      </button>
      {confirmation}
    </dialog>
  );
}

function cancelChallenge(accountPath: string, key: string) {
  void fetch(accountPath + '/signin', {
    method: 'POST',
    keepalive: true,
    headers: { ...actionsHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cancel', key }),
  }).catch(() => {});
}

/** `mount` is where the gateway serves this application, and empty at home. */
export function mountCameraAccount(element: HTMLElement, mount: string, catalogChanged: () => void) {
  const accountPath = mount + '/api/xiaomi-account';
  const root = createRoot(element);
  const dialog = { current: null as HTMLDialogElement | null };
  let active: AbortController | undefined;
  let session: Session | undefined;
  const actions: AccountActions = {
    close,
    run,
    signIn,
    select(id) {
      if (session) {
        session.state.selected = id;
        render();
      }
    },
    start() {
      if (session && !session.state.busy && !session.key) setPhase(session, 'signin');
    },
  };
  function clearChallenge(current: Session) {
    const key = current.key;
    current.key = undefined;
    if (key) cancelChallenge(accountPath, key);
  }
  const render = () =>
    root.render(<AccountDialog dialog={dialog} state={session && { ...session.state }} actions={actions} />);
  function close() {
    active?.abort();
    if (session) clearChallenge(session);
    session = active = undefined;
    dialog.current?.close();
    render();
  }
  function setPhase(current: Session, phase?: State['phase'], image?: string) {
    current.state.phase = phase;
    current.state.image = image;
    if (current === session) render();
  }
  async function load(current: Session) {
    const response = await fetch(accountPath, { signal: AbortSignal.any([current.signal, AbortSignal.timeout(6500)]) });
    if (!response.ok) throw new Error(unavailableMessage);
    const { accounts, saved = [] }: Accounts = (await reply(response, current.signal)) as Accounts;
    current.signal.throwIfAborted();
    const state = current.state;
    state.accounts = accounts;
    state.saved = saved.filter(item => savedId.test(item.id));
    if (!state.saved.some(item => item.id === state.selected)) state.selected = state.saved[0]?.id ?? '';
    state.importReady = false;
    return accounts ? 'חשבונות מוגנים: ' + accounts : 'אפשר לבדוק ולייבא את החשבון שכבר הוגדר בשירות Camera.';
  }
  async function operation(current: Session, message: string, task: () => Promise<string>) {
    current.state.busy = true;
    current.state.status = message;
    render();
    try {
      current.state.status = await task();
    } catch (error) {
      if (!current.signal.aborted) current.state.status = error instanceof Error ? error.message : actionMessage;
    } finally {
      current.state.busy = false;
      if (current === session) render();
    }
  }
  async function reloadAfterChange(current: Session, message?: string) {
    catalogChanged();
    try {
      const status = await load(current);
      return message ?? status;
    } catch {
      if (current.signal.aborted) throw current.signal.reason;
      current.state.accounts = undefined;
      current.state.saved = [];
      current.state.selected = '';
      current.state.importReady = false;
      return (message ? message + ' ' : '') + unavailableMessage;
    }
  }
  function run(kind: Operation) {
    const current = session;
    if (!current || current.state.busy || current.key) return;
    const id = current.state.selected;
    if ((kind === 'refresh' || kind === 'remove') && !savedId.test(id)) return;
    if (kind === 'import' && !current.state.importReady) return;
    const path = kind === 'remove' ? '/saved/' + id : kind === 'refresh' ? '/saved/' + id + '/refresh' : '/' + kind;
    if (kind === 'preview') current.state.importReady = false;
    void operation(current, kind === 'remove' ? 'מנתק את החשבון…' : 'קורא את רשימת המצלמות מ־Xiaomi…', async () => {
      const response = await fetch(accountPath + path, {
        method: kind === 'remove' ? 'DELETE' : 'POST',
        headers: actionsHeader,
        signal: current.signal,
      });
      if (kind === 'remove') {
        if (!response.ok) throw new Error('ניתוק החשבון לא הושלם. אפשר לנסות שוב.');
        const result = (await reply(response, current.signal)) as { removed: boolean };
        return reloadAfterChange(current, result.removed ? 'החשבון השמור נותק.' : 'החשבון כבר אינו שמור.');
      }
      const result = (await reply(response, current.signal)) as Discovery;
      if (!response.ok)
        throw new Error(result.error === 'profileSignIn' ? 'Xiaomi לא קיבל את האימות של החשבון.' : actionMessage);
      const completed = result.refreshedAccounts > 0;
      const message = completed
        ? 'נמצאו ' +
          result.discoveredDevices +
          ' מצלמות ו־' +
          result.matchedChannels +
          ' ערוצים תואמים. ' +
          (result.completeness === 'complete'
            ? 'ערוצים קיימים נשמרו.'
            : 'ייתכן שרשימת Xiaomi חלקית. ערוצים קיימים נשמרו.')
        : 'לא התקבלה רשימה מאומתת של מצלמות מהחשבון.';
      if (kind !== 'preview') return reloadAfterChange(current, message);
      current.state.importReady = completed && result.refreshedAccounts === result.configuredAccounts;
      return message;
    });
  }
  function signIn(action: 'start' | 'answer', fields: Record<string, FormDataEntryValue>) {
    const current = session;
    if (!current || current.state.busy || (action === 'answer' ? !current.key : !!current.key)) return;
    void operation(current, 'מתחבר ל־Xiaomi…', async () => {
      try {
        const response = await fetch(accountPath + '/signin', {
          method: 'POST',
          headers: { ...actionsHeader, 'Content-Type': 'application/json' },
          signal: current.signal,
          body: JSON.stringify({ ...fields, action, key: current.key }),
        });
        if (!response.ok) throw new Error(response.status === 429 ? 'אפשר לנסות שוב בעוד רגע.' : retryMessage);
        const result = (await reply(response, current.signal)) as Enrollment;
        if (result.state === 'connected') {
          current.key = undefined;
          setPhase(current);
          return reloadAfterChange(current, 'החשבון אומת.');
        }
        if (current.signal.aborted) {
          cancelChallenge(accountPath, result.key);
          throw current.signal.reason;
        }
        current.key = result.key;
        setPhase(current, result.state, result.state === 'captcha' ? result.image : undefined);
        return result.state === 'captcha' ? 'הקלידו את הקוד שבתמונה.' : 'הקלידו את קוד האימות ש־Xiaomi שלחה.';
      } catch (error) {
        clearChallenge(current);
        setPhase(current, 'signin');
        throw error;
      }
    });
  }
  window.addEventListener('pagehide', close);
  return {
    open() {
      if (session) return;
      active = new AbortController();
      const current = (session = {
        signal: active.signal,
        state: { busy: true, status: 'בודק את החשבון…', saved: [], selected: '', importReady: false },
      });
      flushSync(render);
      dialog.current?.showModal();
      void operation(current, current.state.status, () => load(current));
    },
  };
}
