/** The steps of a sign-in to Xiaomi. Each one shows what it is given and holds only what is typed in it. */
import { useEffect, useState } from 'react';
import { mount } from './contracts.ts';
import { problems, type Attempt } from './xiaomi-attempt.ts';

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
const responseTypes: Record<string, string> = {
  json: 'JSON',
  html: 'HTML',
  'html-with-netfree-link': 'HTML עם קישור לנטפרי (לא הוכחה למקור השגיאה)',
  other: 'אחר',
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

export type SignInForm = {
  region: string;
  method: 'password' | 'qr';
  username: string;
  password: string;
  showPassword: boolean;
};
export const emptyPassword = { password: '', showPassword: false };

/** The form is kept by the wizard, so a short loss of the service does not empty it. */
export function SignIn({
  form,
  change,
  busy,
  start,
}: {
  form: SignInForm;
  change: (part: Partial<SignInForm>) => void;
  busy: boolean;
  start: (path: string, body: Record<string, string>) => void;
}) {
  const { region, method, username, password, showPassword } = form;
  return (
    <>
      <p>ייבאו מטהרים שכבר משויכים ל־Xiaomi Home. לאחר החיבור, השליטה במטהרים מתבצעת ברשת הביתית.</p>
      <label>
        אזור החשבון
        <select value={region} onChange={event => change({ region: event.target.value })} disabled={busy}>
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
          disabled={busy}
          onChange={event => change({ method: event.target.value === 'qr' ? 'qr' : 'password', ...emptyPassword })}
        >
          <option value="password">שם משתמש וסיסמה (מומלץ)</option>
          <option value="qr">סריקת QR (חלופה)</option>
        </select>
      </label>
      {method === 'password' ? (
        <form
          onSubmit={event => {
            event.preventDefault();
            if (busy || !username.trim() || !password) return;
            change(emptyPassword);
            start('/password', { region, username: username.trim(), password });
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
              onChange={event => change({ username: event.target.value })}
              maxLength={256}
              disabled={busy}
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
              onChange={event => change({ password: event.target.value })}
              maxLength={256}
              disabled={busy}
              required
            />
          </label>
          <button
            type="button"
            disabled={busy}
            aria-pressed={showPassword}
            onClick={() => change({ showPassword: !showPassword })}
          >
            {showPassword ? 'הסתרת סיסמה' : 'הצגת סיסמה'}
          </button>
          <p className="muted">
            הסיסמה נשלחת לשירות AirCare שבמחשב הבית בלבד ואינה נשמרת בדיסק. פרטי ההתחברות הזמניים נמחקים עם סיום האימות
            או ביטולו.
          </p>
          <button className="primary" disabled={busy || !username.trim() || !password}>
            התחברות לחשבון Xiaomi
          </button>
        </form>
      ) : (
        <button className="primary" disabled={busy} onClick={() => start('', { region })}>
          קבלת קוד QR
        </button>
      )}
    </>
  );
}

export function Qr({ id, seconds }: { id: string; seconds: number }) {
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

export function Captcha({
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

export function EmailVerification({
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

export function FailedAttempt({ flow }: { flow: Attempt }) {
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
