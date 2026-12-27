import { useEffect, useRef, useState } from 'react';
import { Volume2 } from 'lucide-react';
import type { TextKey } from '../../../packages/i18n';
import { mount, prefix } from './api';
import { useQuestion } from './useQuestion';
import { boundedJson } from '../../../../../shared/ui/react/device-client.ts';

type VoiceState = {
  model: string;
  current: unknown;
  progress: unknown;
  available: boolean;
  cooldown: boolean;
  unresolved?: boolean;
  catalog: { id: string; name: string }[];
};
type Props = {
  device: string;
  model: string;
  csrf: string;
  disabled: boolean;
  docked: boolean;
  hebrew: boolean;
  text: (key: TextKey) => string;
};
const maxBytes = 16 * 1024 * 1024;
const messages = {
  he: {
    title: 'שפת הודעות השואב',
    local: 'ניהול חבילות קול זמין ביישום המקומי במחשב המארח בלבד.',
    unsupported: 'ניהול חבילות קול טרם אומת לדגם זה.',
    current: 'מזהה שפה בשואב',
    unknown: 'לא ידוע',
    status: 'מצב התקנה מדווח',
    official: 'שפות מקוריות לדגם',
    choose: 'בחירת שפה',
    install: 'התקנה',
    restore: 'שחזור אנגלית מקורית',
    custom: 'חבילת קול מותאמת (ניסיוני)',
    file: 'קובץ tar.gz',
    code: 'מזהה חבילה מותאמת',
    address: 'כתובת IPv4 של המחשב המארח ברשת הביתית',
    addressHint:
      'העתק את כתובת IPv4 של המתאם הביתי מתוך ipconfig. השואב צריך להגיע לכתובת זו בפורט TCP 38749. אין לפתוח פורט בנתב.',
    note: 'יש לעגן את השואב ולהפסיק פעולות תחנה. התקנת חבילה מותאמת אינה תמיכה רשמית בעברית; הקושחה עשויה לדחות אותה. שמור את המחשב דולק עד לסיום.',
    confirm: 'להתקין את החבילה בשואב עצמו? הפעולה משנה את הודעותיו בכל האפליקציות. אין לשלוח שוב עד לבדיקת המצב.',
    confirmCustom:
      'האם בדקת את התאמת ההודעות לדגם? אישור זה ישלח חבילת קול מותאמת לשואב; אין ודאות שהקושחה תקבל אותה. ניתן לנסות שחזור אנגלית דרך ההתקנה המקורית.',
    pending: 'שולח בקשת התקנה…',
    accepted: 'השואב אישר את קבלת הפקודה. ההתקנה עדיין לא אומתה; בדוק את מצב ההתקנה והאזן לשואב.',
    rejected: 'השואב דחה את הפקודה.',
    uncertain: 'תוצאת השליחה לא ידועה. אין לשלוח שוב לפני בדיקת מצב השואב.',
    error: 'הבקשה לא הצליחה',
    invalid: 'בחר קובץ תקין עד 16MB, מזהה CUSTOM וכתובת IPv4 פרטית של המחשב.',
    refresh: 'רענון מצב',
    cooldown: 'נשלחה בקשה לאחרונה. יש להמתין ולעקוב אחר השואב.',
    unresolved:
      'לא ידוע אם בקשת ההתקנה הקודמת הגיעה לשואב. אפשר יהיה לשלוח שוב כשהשואב ידווח על החבילה, או בעוד עשר דקות.',
    archive: 'החבילה אינה תואמת למבנה המקורי של הדגם שנבחר או לא עברה אימות.',
    conflict: 'השואב אינו פנוי, נשלחה בקשה לאחרונה, או ששרת ההורדה אינו יכול להיפתח בכתובת שנבחרה.',
    offline: 'לא התקבל דיווח שפה מהשואב. אין לשלוח פקודה ללא זיהוי המאפיין.',
  },
  en: {
    title: 'Robot voice prompts',
    local: 'Voice pack management is available in the host computer’s local app only.',
    unsupported: 'Voice pack management has not been qualified for this model.',
    current: 'Reported voice ID',
    unknown: 'Unknown',
    status: 'Reported installation state',
    official: 'Original languages for this model',
    choose: 'Choose language',
    install: 'Install',
    restore: 'Restore original English',
    custom: 'Custom voice pack (experimental)',
    file: 'tar.gz file',
    code: 'Custom pack ID',
    address: 'Host computer LAN IPv4 address',
    addressHint:
      'Use ipconfig to find the home network adapter address. The robot must reach TCP port 38749. Do not forward this port on the router.',
    note: 'Dock the robot and stop station work. Custom packs are not official Hebrew support; firmware may reject them. Keep the host running until completion.',
    confirm:
      'Install this pack on the robot? This changes its prompts for all apps. Do not resend until you check its state.',
    confirmCustom:
      'Have you checked the prompt compatibility? This sends a custom pack to the robot; firmware support is unconfirmed. Original English can be requested using the restore action.',
    pending: 'Sending installation request…',
    accepted:
      'The robot acknowledged the command. Installation is not verified; check progress and listen to the robot.',
    rejected: 'The robot rejected the command.',
    uncertain: 'Delivery is unknown. Check the robot before sending again.',
    error: 'Request failed',
    invalid: 'Choose a valid file up to 16MB, the CUSTOM ID and the host’s private IPv4 address.',
    refresh: 'Refresh status',
    cooldown: 'A request was recently sent. Wait and check the robot.',
    unresolved:
      'It is unknown whether the previous install request reached the robot. You can send again once the robot reports the pack, or in ten minutes.',
    archive: 'The archive does not match the selected model’s original structure or failed validation.',
    conflict:
      'The robot is busy, a recent request exists, or the download listener could not bind to the selected address.',
    offline: 'No voice property was reported by the robot. Commands are disabled until it is identified.',
  },
};

function privateAddress(value: string): boolean {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(value)) return false;
  const [a = -1, b = -1, c = -1, d = -1] = value.split('.').map(Number);
  return (
    [a, b, c, d].every(n => n >= 0 && n <= 255) &&
    d !== 0 &&
    d !== 255 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
  );
}
function decode(value: unknown): VoiceState {
  if (typeof value !== 'object' || value === null) throw new Error('invalid voice response');
  const v = value as VoiceState;
  if (
    typeof v.model !== 'string' ||
    typeof v.available !== 'boolean' ||
    typeof v.cooldown !== 'boolean' ||
    !Array.isArray(v.catalog) ||
    !v.catalog.every(p => p && typeof p.id === 'string' && typeof p.name === 'string')
  )
    throw new Error('invalid voice response');
  return v;
}
export function VoiceSettings({ device, model, csrf, disabled, docked, hebrew, text }: Props) {
  const { ask, confirmation } = useQuestion(text);
  const t = messages[hebrew ? 'he' : 'en'];
  const supported = ['dreame.vacuum.r2253w', 'dreame.vacuum.r2416c'].includes(model);
  const [state, setState] = useState<VoiceState>();
  const [readError, setReadError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState('');
  const [file, setFile] = useState<File>();
  const id = 'CUSTOM';
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const path = `${prefix}/devices/${encodeURIComponent(device)}/voice`;
  useEffect(() => {
    if (mount || !supported || disabled) return;
    const controller = new AbortController();
    let active = false;
    async function update() {
      if (active) return;
      active = true;
      try {
        const response = await fetch(path, {
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (!response.ok) throw new Error('status');
        const v = decode(await boundedJson(response, 256 * 1024));
        if (v.model !== model) throw new Error('voice model mismatch');
        if (!controller.signal.aborted) {
          setState(v);
          setReadError(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setReadError(true);
          setState(undefined);
        }
      } finally {
        active = false;
      }
    }
    void update();
    const timer = window.setInterval(() => void update(), 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [path, model, supported, disabled, refresh]);
  const reported =
    state?.progress && typeof state.progress === 'object' ? (state.progress as Record<string, unknown>) : undefined;
  const installing = ['downloading', 'installing', 'updating'].includes(String(reported?.state));
  const percent =
    typeof reported?.progress === 'number' &&
    Number.isFinite(reported.progress) &&
    reported.progress >= 0 &&
    reported.progress <= 100
      ? reported.progress
      : undefined;
  const blocked =
    disabled || !docked || busy || !state?.available || state.model !== model || state.cooldown || installing;
  const valid =
    !!file &&
    file.size > 0 &&
    file.size <= maxBytes &&
    file.name.toLowerCase().endsWith('.tar.gz') &&
    /^[A-Z0-9_]{1,16}$/.test(id) &&
    !state?.catalog.some(p => p.id === id) &&
    privateAddress(address);
  // The page goes on while the question is open, so the newest render decides after the answer.
  const newest = useRef({ blocked, csrf });
  newest.current = { blocked, csrf };
  async function send(official?: string) {
    if (blocked) return;
    if (official === undefined && !valid) {
      setNotice(t.invalid);
      return;
    }
    if (!(await ask(official === undefined ? t.confirmCustom : t.confirm))) return;
    if (newest.current.blocked) {
      setNotice(t.conflict);
      return;
    }
    setBusy(true);
    setNotice(t.pending);
    try {
      const query = new URLSearchParams({ id, address });
      const response = await fetch(path + (official === undefined ? `/custom?${query}` : '/official'), {
        method: 'POST',
        cache: 'no-store',
        signal: AbortSignal.timeout(45000),
        headers: {
          'X-Dreame-CSRF': newest.current.csrf,
          'Content-Type': official === undefined ? 'application/octet-stream' : 'application/json',
        },
        body: official === undefined ? file : JSON.stringify({ id: official }),
      });
      if (!response.ok) {
        setNotice(
          response.status === 422
            ? t.archive
            : response.status === 409
              ? t.conflict
              : `${t.error} (${response.status})`,
        );
        return;
      }
      const result = (await boundedJson(response, 64 * 1024)) as { outcome?: unknown } | null;
      setNotice(
        result?.outcome === 'accepted' ? t.accepted : result?.outcome === 'rejected' ? t.rejected : t.uncertain,
      );
    } catch {
      setNotice(t.uncertain);
    } finally {
      setState(undefined);
      setRefresh(n => n + 1);
      setBusy(false);
    }
  }
  return (
    <section className="panel detail voice-settings">
      <div className="robot-settings-title">
        <span className="small-icon">
          <Volume2 size={18} />
        </span>
        <h2>{t.title}</h2>
      </div>
      {mount ? (
        <p>{t.local}</p>
      ) : !supported ? (
        <p>{t.unsupported}</p>
      ) : (
        <>
          <p className="info-copy">{t.note}</p>
          <dl className="voice-status">
            <dt>{t.current}</dt>
            <dd dir="auto">{state?.current == null ? t.unknown : String(state.current)}</dd>
            <dt>{t.status}</dt>
            <dd dir="ltr">
              {state?.progress == null
                ? t.unknown
                : typeof state.progress === 'string'
                  ? state.progress
                  : JSON.stringify(state.progress)}
            </dd>
          </dl>
          {percent !== undefined && <progress aria-label={t.status} max={100} value={percent} />}
          <button
            type="button"
            className="secondary-button"
            disabled={busy || disabled}
            onClick={() => setRefresh(n => n + 1)}
          >
            {t.refresh}
          </button>
          {(readError || (state && !state.available)) && <p role="status">{t.offline}</p>}
          {state?.cooldown && <p role="status">{state.unresolved ? t.unresolved : t.cooldown}</p>}
          <div className="voice-fields">
            <label>
              {t.official}
              <select value={selection} disabled={blocked} onChange={e => setSelection(e.target.value)}>
                <option value="">{t.choose}</option>
                {state?.catalog.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.id})
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="secondary-button"
              disabled={blocked || !selection}
              onClick={() => void send(selection)}
            >
              {t.install}
            </button>
            <button type="button" className="secondary-button" disabled={blocked} onClick={() => void send('EN')}>
              {t.restore}
            </button>
          </div>
          <h3>{t.custom}</h3>
          <div className="voice-fields">
            <label>
              {t.file}
              <input
                type="file"
                accept=".tar.gz,.gz,application/gzip"
                disabled={blocked}
                onChange={e => setFile(e.target.files?.[0])}
              />
            </label>
            <label>
              {t.code}
              <input dir="ltr" value={id} readOnly />
            </label>
            <label>
              {t.address}
              <input
                dir="ltr"
                value={address}
                maxLength={15}
                placeholder="192.168.1.10"
                disabled={blocked}
                onChange={e => setAddress(e.target.value.trim())}
              />
            </label>
            <small>{t.addressHint}</small>
            <button type="button" className="secondary-button" disabled={blocked || !valid} onClick={() => void send()}>
              {t.install}
            </button>
          </div>
          {notice && (
            <p role="status" aria-live="polite">
              {notice}
            </p>
          )}
          {confirmation}
        </>
      )}
    </section>
  );
}
