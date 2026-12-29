import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { array, bool, decode, deviceClient, num, object, str } from '../../../shared/ui/react/device-client.ts';
import { DeviceDialog, useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { mount } from './contracts.ts';

const regions = [
  ['de', 'אירופה'],
  ['cn', 'סין היבשתית'],
  ['sg', 'סינגפור'],
  ['us', 'ארצות הברית'],
  ['ru', 'רוסיה'],
  ['tw', 'טייוואן'],
  ['in', 'הודו'],
  ['i2', 'הודו (שרת נוסף)'],
];
const statuses = {
  noAddress: 'Xiaomi לא דיווחה כתובת מקומית',
  offline: 'ממתין לחיבור לרשת',
  reachable: 'זמין ברשת · ממתין לאימות',
  addressConflict: 'המכשיר בכתובת הזו אינו תואם לחשבון',
};
const problems: Record<string, string> = {
  xiaomiCaptchaLimit: 'בוצעו יותר מדי ניסיונות אימות תמונה. התחברו מחדש.',
  xiaomiCaptchaInvalid: 'קוד האימות שגוי או פג. התחברו מחדש לקבלת תמונה חדשה.',
  xiaomiCaptchaImage: 'לא התקבלה תמונת אימות תקינה מ־Xiaomi. התחברו מחדש.',
  xiaomiAuthorization: 'Xiaomi לא אישרה את החיבור או שההרשאה פגה. התחברו מחדש.',
  xiaomiForbidden:
    'בקשת ההתחברות נדחתה (HTTP 403). לא ניתן לקבוע מהתשובה בלבד אם המקור הוא Xiaomi או גורם בדרך. מסרו לתמיכה את פרטי האבחון שלהלן. אין צורך לשנות את אזור החשבון בגלל שגיאה זו.',
  xiaomiVerification:
    'Xiaomi דורשת אימות חשבון שלא ניתן להשלים במסלול הזה. נסו להתחבר מחדש או להשתמש בכלי החיצוני ובהוספה ידנית.',
  xiaomiEmailUnsupported: 'החשבון אינו מציע אימות במייל. אפשר להשתמש בכלי החיצוני ובהוספה ידנית.',
  xiaomiEmailLimit: 'הגעתם למגבלת ניסיונות האימות או שליחת הקוד. המתינו לפני התחברות מחדש.',
  xiaomiEmailSend:
    'Xiaomi לא אישרה שליחת קוד למייל. ייתכן שקיימת הגבלת שליחה או דרישת אימות נוספת. אין לבצע ניסיונות רבים ברצף.',
  xiaomiEmailInvalid: 'Xiaomi לא אישרה את הקוד. בדקו שהזנתם את הקוד העדכני ונסו שוב.',
  xiaomiEmailFinish: 'לא ניתן היה להשלים את הרשאת החשבון לאחר האימות. התחברו מחדש או השתמשו בהוספה ידנית.',
  xiaomiProtocol: 'התקבלה תשובה לא מזוהה מ־Xiaomi. אפשר לנסות שוב או להשתמש בהוספה ידנית.',
  xiaomiUnavailable: 'השירות של Xiaomi אינו זמין כרגע. בדקו את החיבור לאינטרנט ונסו שוב.',
  xiaomiTransport: 'הקשר עם שרת Xiaomi נותק. נסו להתחבר שוב.',
  xiaomiTls: 'Windows לא הצליח לאמת את תעודת האבטחה של שרת Xiaomi. נסו שוב מאוחר יותר.',
  xiaomiNetFree: 'התקבלה שגיאת HTTP 418 בחיבור המזוהה עם נטפרי. פנו לתמיכת נטפרי לבירור וציינו את פרטי האבחון.',
  xiaomiRequestRejected: 'בקשת החיבור ל־Xiaomi נדחתה עם HTTP 418. פנו לתמיכה עם שלב החיבור ושעת התקלה.',
  xiaomiTimeout: 'החיבור ל־Xiaomi ארך זמן רב מדי. נסו שוב.',
  xiaomiQrExpired: 'תוקף הקוד פג. קבלו קוד חדש כדי להתחבר.',
  xiaomiRateLimit: 'Xiaomi הגבילה את מספר הניסיונות. המתינו מעט לפני ניסיון נוסף.',
  xiaomiInventory: 'לא ניתן לקרוא את רשימת המכשירים מ־Xiaomi. בדקו את האזור ואת הרשאות החשבון.',
  xiaomiSessionExpired: 'זמן הייבוא הסתיים. התחברו מחדש כדי לטעון את הרשימה.',
  xiaomiNoAttempt: 'ההתחברות הזו כבר הסתיימה.',
  xiaomiBusy: 'מבוצעת פעולה מול Xiaomi. נסו שוב בעוד רגע.',
  xiaomiBadSelection: 'רשימת המכשירים השתנתה. רעננו אותה ובחרו שוב.',
};
const responseTypes: Record<string, string> = {
  json: 'JSON',
  html: 'HTML',
  'html-with-netfree-link': 'HTML עם קישור לנטפרי (לא הוכחה למקור השגיאה)',
  other: 'אחר',
};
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
const stages: Record<string, string> = {
  password: 'התחברות באמצעות סיסמה',
  email: 'אימות חשבון במייל',
  captcha: 'אימות תמונה',
  qr: 'טעינת הקוד',
  approval: 'המתנה לאישור בטלפון',
  handshake: 'אימות הכניסה',
  inventory: 'טעינת רשימת המטהרים',
};
const api = deviceClient(
  mount + '/api/xiaomi',
  { 'X-AirCare-Client': 'web' },
  {
    error: code => problems[code] ?? 'הפעולה מול Xiaomi לא הושלמה.',
    renew: async () => {
      await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    },
  },
);

type Candidate = {
  key: string;
  model: string;
  name: string;
  room: string;
  shared: boolean;
  availability: keyof typeof statuses;
  registered: boolean;
  selectable: boolean;
};
type Result = { key: string; name: string; code: string; id: string | null };
type Attempt = {
  id: string;
  phase: string;
  method: string;
  challenge: number | null;
  error: string | null;
  errorStage: string | null;
  errorStatus?: number | null;
  emailSent: boolean;
  emailRetrySeconds: number;
  emailCanSend: boolean;
  emailError: string | null;
  errorTarget?: string | null;
  errorResponseType?: string | null;
  errorViaNetFree?: boolean;
  errorAt?: string | null;
  restricted: boolean;
  seconds: number | null;
  devices: Candidate[];
  results: Result[];
};
const phases = new Set([
  'starting',
  'qr',
  'captcha',
  'email',
  'emailSending',
  'emailVerifying',
  'loading',
  'ready',
  'importing',
  'done',
  'failed',
]);
const isCandidate = (x: unknown): x is Candidate =>
  object(x) &&
  str(x.key) &&
  /^[a-f0-9]{24}$/.test(x.key) &&
  str(x.model) &&
  str(x.name) &&
  str(x.room) &&
  bool(x.shared) &&
  bool(x.registered) &&
  bool(x.selectable) &&
  str(x.availability) &&
  Object.hasOwn(statuses, x.availability);
const isResult = (x: unknown): x is Result =>
  object(x) && str(x.key) && str(x.name) && str(x.code) && (x.id === null || (str(x.id) && /^[a-f0-9]{8}$/.test(x.id)));
const isAttempt = (x: unknown): x is Attempt =>
  object(x) &&
  str(x.id) &&
  /^[a-f0-9]{32}$/.test(x.id) &&
  str(x.phase) &&
  phases.has(x.phase) &&
  (x.method === 'qr' || x.method === 'password') &&
  (x.challenge === null ||
    (num(x.challenge) && Number.isInteger(x.challenge) && x.challenge >= 1 && x.challenge <= 4)) &&
  bool(x.emailSent) &&
  num(x.emailRetrySeconds) &&
  bool(x.emailCanSend) &&
  (x.emailError === null || str(x.emailError)) &&
  (x.error === null || str(x.error)) &&
  (x.errorStage === null || str(x.errorStage)) &&
  bool(x.restricted) &&
  (x.errorStatus == null || num(x.errorStatus)) &&
  (x.errorTarget == null || str(x.errorTarget)) &&
  (x.errorResponseType == null || str(x.errorResponseType)) &&
  (x.errorViaNetFree === undefined || bool(x.errorViaNetFree)) &&
  (x.errorAt == null || str(x.errorAt)) &&
  (x.seconds === null || num(x.seconds)) &&
  array(x.devices, isCandidate) &&
  array(x.results, isResult);
const current = (x: unknown) =>
  decode<{ attempt: Attempt | null }>(x, object(x) && (x.attempt === null || isAttempt(x.attempt)));
const attempt = (x: unknown) => decode<Attempt>(x, isAttempt(x));

function Qr({ id, seconds }: { id: string; seconds: number }) {
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    void fetch(`${mount}/api/xiaomi/${id}/qr`, {
      headers: { 'X-AirCare-Client': 'web' },
      cache: 'no-store',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
    })
      .then(response => {
        if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error();
        return response.blob();
      })
      .then(blob => {
        if (!abort.signal.aborted) {
          url = URL.createObjectURL(blob);
          setImage(url);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  return (
    <div className="xiaomi-qr">
      <h3>סרקו בטלפון שכבר מחובר ל־Xiaomi Home</h3>
      <p>
        סרקו עם הטלפון שבו המטהר מופיע ב־Xiaomi Home ואשרו את הכניסה. אם Xiaomi מבקשת אימות נוסף, השלימו אותו באתר שלה
        בטלפון.
      </p>
      {image ? (
        <img src={image} width="230" height="230" alt="קוד QR להתחברות לחשבון Xiaomi" />
      ) : (
        <p role="status">{failed ? 'טעינת הקוד נכשלה. בטלו את ההתחברות כדי לקבל קוד חדש.' : 'טוען קוד…'}</p>
      )}
      <span className="muted">תוקף הקוד · {Math.ceil(seconds / 60)} דקות</span>
    </div>
  );
}

function Captcha({
  id,
  challenge,
  busy,
  submit,
}: {
  id: string;
  challenge: number;
  busy: boolean;
  submit: (code: string) => void;
}) {
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [code, setCode] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    let url: string | undefined;
    setFailed(false);
    setImage('');
    void fetch(`${mount}/api/xiaomi/${id}/captcha/${challenge}`, {
      headers: { 'X-AirCare-Client': 'web' },
      cache: 'no-store',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
    })
      .then(response => {
        if (!response.ok || !['image/png', 'image/jpeg'].includes(response.headers.get('content-type') ?? ''))
          throw new Error();
        return response.blob();
      })
      .then(blob => {
        if (!abort.signal.aborted) {
          url = URL.createObjectURL(blob);
          setImage(url);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, challenge, retry]);
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        if (!busy && image && /^[A-Za-z0-9]{1,32}$/.test(code.trim())) {
          submit(code.trim());
          setCode('');
        }
      }}
    >
      <div className="xiaomi-qr">
        <h3>אימות באמצעות תמונה (CAPTCHA)</h3>
        <p>
          {challenge > 1
            ? 'Xiaomi מבקשת אימות נוסף. הזינו את הקוד שבתמונה החדשה.'
            : 'Xiaomi מבקשת לוודא שאתם מבצעים את ההתחברות בעצמכם.'}
        </p>
        {image ? (
          <>
            <img src={image} alt="תמונת האימות של Xiaomi" />
            <a href={image} target="_blank" rel="noreferrer">
              פתיחת התמונה בחלון נפרד
            </a>
          </>
        ) : (
          <p role="status">{failed ? 'טעינת התמונה נכשלה.' : 'טוען תמונת אימות…'}</p>
        )}
        {failed && (
          <button type="button" disabled={busy} onClick={() => setRetry(value => value + 1)}>
            טעינה חוזרת של התמונה
          </button>
        )}
      </div>
      <label>
        הקוד שמופיע בתמונה
        <input
          dir="ltr"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={32}
          value={code}
          onChange={event => setCode(event.target.value)}
          disabled={busy}
          required
        />
      </label>
      <p className="muted">יש להקפיד על אותיות גדולות וקטנות. אם התמונה אינה קריאה, ניתן לבטל ולהתחבר מחדש.</p>
      <button className="primary" disabled={busy || !image || !/^[A-Za-z0-9]{1,32}$/.test(code.trim())}>
        אימות והמשך
      </button>
    </form>
  );
}

function EmailVerification({
  flow,
  busy,
  send,
  submit,
}: {
  flow: Attempt;
  busy: boolean;
  send: () => void;
  submit: (code: string) => void;
}) {
  const [code, setCode] = useState('');
  return (
    <div>
      <h3>אימות נוסף באמצעות המייל</h3>
      <p>
        {flow.emailSent
          ? 'Xiaomi אישרה את בקשת שליחת הקוד. בדקו את תיבת המייל המשויכת לחשבון (גם בתיקיית הספאם). הזינו כאן את הקוד האחרון שהתקבל.'
          : 'Xiaomi דורשת אימות נוסף כדי להשלים את ההתחברות. לחצו על שליחת קוד למייל המשויך לחשבון.'}
      </p>
      {flow.emailError && <p role="alert">{problems[flow.emailError] ?? 'האימות לא הושלם.'}</p>}
      {flow.emailSent && (
        <form
          onSubmit={event => {
            event.preventDefault();
            if (!busy && /^[0-9]{6}$/.test(code)) {
              submit(code);
              setCode('');
            }
          }}
        >
          <label>
            קוד האימות מהמייל
            <input
              dir="ltr"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={event => setCode(event.target.value.replace(/[^0-9]/g, ''))}
              disabled={busy}
              required
            />
          </label>
          <button className="primary" disabled={busy || !/^[0-9]{6}$/.test(code)}>
            אימות והמשך
          </button>
        </form>
      )}
      <button
        type="button"
        className={flow.emailSent ? undefined : 'primary'}
        disabled={busy || !flow.emailCanSend || flow.emailRetrySeconds > 0}
        onClick={send}
      >
        {flow.emailSent
          ? `שליחה חוזרת${flow.emailRetrySeconds > 0 ? ` (${flow.emailRetrySeconds} שניות)` : ''}`
          : 'שליחת קוד למייל (Get code)'}
      </button>
      {!flow.emailCanSend && <p className="muted">הגעתם למגבלת השליחה בניסיון זה. אפשר עדיין להזין את הקוד האחרון.</p>}
      <p className="muted">אין להזין את הקוד בחלון אחר. Xiaomi עשויה להגביל את מספר הקודים ביום.</p>
    </div>
  );
}

export function XiaomiWizard({
  close,
  manual,
  imported,
}: {
  close: () => void;
  manual: () => void;
  imported: (id?: string) => void;
}) {
  const [region, setRegion] = useState('de');
  const [method, setMethod] = useState<'password' | 'qr'>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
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
  const perform = (action: () => Promise<void>) => {
    void operation.perform(action);
  };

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
    setPassword('');
    setShowPassword(false);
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
      {flow === null && !localOffline && (
        <SignIn
          region={region}
          setRegion={setRegion}
          operation={operation}
          method={method}
          setMethod={setMethod}
          setPassword={setPassword}
          setShowPassword={setShowPassword}
          username={username}
          password={password}
          perform={perform}
          reload={reload}
          setUsername={setUsername}
          showPassword={showPassword}
        />
      )}
      {flow?.phase === 'qr' && reachable && !localOffline && (
        <Qr key={flow.id} id={flow.id} seconds={flow.seconds ?? 0} />
      )}
      {flow?.phase === 'captcha' && flow.challenge !== null && reachable && !localOffline && (
        <Captcha
          key={`${flow.id}:${flow.challenge}`}
          id={flow.id}
          challenge={flow.challenge}
          busy={operation.busy}
          submit={code =>
            perform(async () => {
              reload(await api(`/${flow.id}/captcha`, attempt, 'POST', { challenge: flow.challenge, code }));
            })
          }
        />
      )}
      {flow?.phase === 'email' && reachable && !localOffline && (
        <EmailVerification
          key={flow.id}
          flow={flow}
          busy={operation.busy}
          send={() =>
            perform(async () => {
              reload(await api(`/${flow.id}/email/send`, attempt, 'POST'));
            })
          }
          submit={code =>
            perform(async () => {
              reload(await api(`/${flow.id}/email/verify`, attempt, 'POST', { code }));
            })
          }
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
          operation={operation}
          select={select}
          perform={perform}
          reload={reload}
          disconnect={disconnect}
          imported={imported}
          close={close}
        />
      )}
      {operation.notice && <p role="alert">{operation.notice}</p>}
      <div className="xiaomi-footer">
        {flow && (
          <button disabled={operation.busy} onClick={() => perform(disconnect)}>
            {flow.phase === 'failed'
              ? 'התחברות מחדש'
              : flow.phase === 'qr' ||
                  flow.phase === 'captcha' ||
                  flow.phase === 'email' ||
                  flow.phase === 'emailSending' ||
                  flow.phase === 'emailVerifying' ||
                  flow.phase === 'starting'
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

function SignIn({
  region,
  setRegion,
  operation,
  method,
  setMethod,
  setPassword,
  setShowPassword,
  username,
  password,
  perform,
  reload,
  setUsername,
  showPassword,
}: {
  region: string;
  setRegion: Dispatch<SetStateAction<string>>;
  operation: ReturnType<typeof useOperation>;
  method: 'password' | 'qr';
  setMethod: Dispatch<SetStateAction<'password' | 'qr'>>;
  setPassword: Dispatch<SetStateAction<string>>;
  setShowPassword: Dispatch<SetStateAction<boolean>>;
  username: string;
  password: string;
  perform: (action: () => Promise<void>) => void;
  reload: (next?: Attempt | null | undefined) => void;
  setUsername: Dispatch<SetStateAction<string>>;
  showPassword: boolean;
}) {
  return (
    <>
      <p>ייבאו מטהרים שכבר משויכים ל־Xiaomi Home. לאחר החיבור, השליטה במטהרים מתבצעת ברשת הביתית.</p>
      <label>
        אזור החשבון
        <select value={region} onChange={event => setRegion(event.target.value)} disabled={operation.busy}>
          {regions.map(([value, name]) => (
            <option key={value} value={value}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">בחרו את האזור שמוגדר באפליקציית Xiaomi Home.</p>
      <label>
        דרך ההתחברות
        <select
          value={method}
          disabled={operation.busy}
          onChange={event => {
            setMethod(event.target.value === 'qr' ? 'qr' : 'password');
            setPassword('');
            setShowPassword(false);
          }}
        >
          <option value="password">שם משתמש וסיסמה (מומלץ)</option>
          <option value="qr">סריקת QR (חלופה)</option>
        </select>
      </label>
      {method === 'password' ? (
        <form
          onSubmit={event => {
            event.preventDefault();
            if (operation.busy || !username.trim() || !password) return;
            const credentials = { region, username: username.trim(), password };
            setPassword('');
            setShowPassword(false);
            perform(async () => {
              reload(await api('/password', attempt, 'POST', credentials));
            });
          }}
        >
          <label>
            חשבון Xiaomi (דוא״ל, טלפון או מזהה משתמש)
            <input
              dir="ltr"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              onChange={event => setUsername(event.target.value)}
              maxLength={256}
              disabled={operation.busy}
              required
            />
          </label>
          <label>
            סיסמה
            <input
              dir="ltr"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={event => setPassword(event.target.value)}
              maxLength={256}
              disabled={operation.busy}
              required
            />
          </label>
          <button
            type="button"
            disabled={operation.busy}
            aria-pressed={showPassword}
            onClick={() => setShowPassword(value => !value)}
          >
            {showPassword ? 'הסתרת סיסמה' : 'הצגת סיסמה'}
          </button>
          <p className="muted">
            הסיסמה נשלחת לשירות AirCare שבמחשב הבית בלבד ואינה נשמרת בדיסק. פרטי ההתחברות הזמניים נמחקים עם סיום האימות
            או ביטולו.
          </p>
          <button className="primary" disabled={operation.busy || !username.trim() || !password}>
            התחברות לחשבון Xiaomi
          </button>
        </form>
      ) : (
        <button
          className="primary"
          disabled={operation.busy}
          onClick={() =>
            perform(async () => {
              reload(await api('', attempt, 'POST', { region }));
            })
          }
        >
          קבלת קוד QR
        </button>
      )}
    </>
  );
}

function FailedAttempt({ flow }: { flow: Attempt }) {
  return (
    <div role="alert">
      {flow.errorStage && stages[flow.errorStage] && (
        <p>
          <strong>{stages[flow.errorStage]}</strong>
        </p>
      )}
      <p>{flow.error ? (problems[flow.error] ?? 'ההתחברות נכשלה.') : 'ההתחברות נכשלה.'}</p>
      {flow.errorStatus && flow.errorTarget && (
        <p dir="ltr">
          <code>
            HTTP {flow.errorStatus} · {flow.errorTarget}
          </code>
        </p>
      )}
      {flow.errorAt && (
        <p>
          שעת התקלה: <bdi>{flow.errorAt}</bdi> (UTC)
        </p>
      )}
      {flow.errorResponseType && <p>סוג התשובה: {responseTypes[flow.errorResponseType] ?? 'לא ידוע'}</p>}
      {flow.errorViaNetFree && <p>זוהתה תעודת TLS של נטפרי בחיבור. נתון זה אינו קובע מי יצר את השגיאה.</p>}
      {flow.error === 'xiaomiForbidden' && (
        <p>
          <a href="https://www.mi.com/global/support/contact/" target="_blank" rel="noreferrer">
            תמיכת Xiaomi
          </a>
          {flow.errorViaNetFree && (
            <>
              {' '}
              ·{' '}
              <a href="https://netfree.link/quick-support" target="_blank" rel="noreferrer">
                בירור תעבורה מול נטפרי
              </a>
            </>
          )}
        </p>
      )}
      {flow.error === 'xiaomiNetFree' && (
        <p>
          <a href="https://netfree.link/quick-support" target="_blank" rel="noreferrer">
            תמיכת נטפרי
          </a>
        </p>
      )}
    </div>
  );
}

function DeviceChoice({
  flow,
  selected,
  operation,
  select,
  perform,
  reload,
  disconnect,
  imported,
  close,
}: {
  flow: Attempt;
  selected: string[];
  operation: ReturnType<typeof useOperation>;
  select: Dispatch<SetStateAction<string[]>>;
  perform: (action: () => Promise<void>) => void;
  reload: (next?: Attempt | null | undefined) => void;
  disconnect: () => Promise<void>;
  imported: (id?: string | undefined) => void;
  close: () => void;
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
                  disabled={
                    operation.busy || !item.selectable || (selected.length === 16 && !selected.includes(item.key))
                  }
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
          disabled={
            operation.busy || !selected.some(key => flow.devices.some(item => item.key === key && item.selectable))
          }
          onClick={() =>
            perform(async () => {
              reload(await api(`/${flow.id}/import`, attempt, 'POST', { keys: selected }));
              select([]);
            })
          }
        >
          ייבוא המטהרים שנבחרו
        </button>
        <button
          disabled={operation.busy}
          onClick={() =>
            perform(async () => {
              select([]);
              reload(await api(`/${flow.id}/refresh`, attempt, 'POST'));
            })
          }
        >
          רענון רשימה
        </button>
        {flow.phase === 'done' && (
          <button
            disabled={operation.busy}
            onClick={() =>
              perform(async () => {
                await disconnect();
                imported(flow.results.find(result => result.id)?.id ?? undefined);
                close();
              })
            }
          >
            סיום ומעבר למטהרים
          </button>
        )}
      </div>
    </>
  );
}
