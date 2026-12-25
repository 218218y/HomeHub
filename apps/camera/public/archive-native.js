// The trial of watching a recording in VLC. A small program on the same computer opens it, and the browser gives up its
// own viewing until that player is closed.
import { readJson } from './bounded-json.js';

/**
 * What the local VLC part answers.
 * @typedef {{state?: string, recoveryAt?: number, handoff?: number, id?: string}} Reply
 * @typedef {{
 *   operation: string, key: string, at: number, restore: (at?: number) => void,
 *   id?: string | undefined, recoveryAt?: number, finished?: boolean, closing?: boolean
 * }} Session
 *
 * What the page shows of it.
 * @typedef {{
 *   offered: boolean, opening: boolean, session: boolean, recoverable: boolean, closing: boolean, message: string
 * }} NativeView
 * @typedef {{
 *   open: (pairCode: string) => Promise<void>, back: () => Promise<void>, recover: () => Promise<void>
 * }} NativeActions `back` returns to the time that was chosen, and `recover` to the last time that VLC reported.
 */
/** Where no such program is known. @type {NativeView} */
export const noNativePlayer = {
  offered: false,
  opening: false,
  session: false,
  recoverable: false,
  closing: false,
  message: 'יש להפעיל במחשב את רכיב VLC של HomeHub ולהדביק ממנו את קוד הצימוד.',
};

const sourceTime = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  dateStyle: 'short',
  timeStyle: 'medium',
});

/**
 * @param {{
 *   show: (patch: Partial<NativeView>) => void,
 *   selection: () => {camera?: string | undefined, at?: number | undefined},
 *   beforeOpen: (at: number) => (at?: number) => void,
 *   endpoint?: {origin: string, broker: string} | null
 * }} options
 */
export function bindNativeArchive({ show, selection, beforeOpen, endpoint }) {
  const broker = endpoint?.broker;
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(broker ?? '')?.[1]);
  if (
    endpoint?.origin !== location.origin ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    broker === location.origin
  ) {
    return {
      actions: undefined,
      active: () => false,
      enable(/** @type {boolean} */ _value) {},
      close: () => undefined,
    };
  }
  /** @type {Session | undefined} */
  let session;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let opening = false;
  let revision = 0;

  /** @param {string} path @param {string} key @param {object} [body] @returns {Promise<Reply>} */
  async function command(path, key, body, keepalive = false) {
    const signal = AbortSignal.timeout(7000);
    const response = await fetch(broker + path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'omit',
      redirect: 'error',
      keepalive,
      signal,
      headers: { 'X-HomeHub-Archive-Pair': key, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw new Error(
        response.status === 403
          ? 'קוד הצימוד לא התקבל.'
          : response.status === 409
            ? 'כבר פתוח נגן VLC מקומי.'
            : 'לא ניתן לפתוח את ההקלטה ב־VLC.',
      );
    return /** @type {Reply} */ (await readJson(response, signal, 64 * 1024));
  }

  /** @param {Session} current */
  async function poll(current) {
    if (session !== current) return;
    try {
      const { state, recoveryAt } = await command('/status?id=' + current.id, current.key);
      if (session !== current) return;
      if (state === 'open-failed') {
        current.finished = true;
        await restoreBrowser(current, undefined, 'פתיחת VLC נכשלה. הניגון חזר לדפדפן.');
        return;
      }
      if (['ended', 'closed', 'time-limit', 'continuation-unverified', 'error', 'ready'].includes(state ?? '')) {
        current.finished = true;
        if (
          state === 'error' &&
          recoveryAt !== undefined &&
          Number.isSafeInteger(recoveryAt) &&
          recoveryAt > current.at &&
          recoveryAt * 1000 <= Date.now()
        ) {
          current.recoveryAt = recoveryAt;
          show({
            recoverable: true,
            message: 'ניגון VLC נעצר. הזמן האחרון שדווח מההקלטה הוא ' + sourceTime.format(recoveryAt * 1000) + '.',
          });
        } else {
          /** @type {Partial<Record<string, string>>} */
          const reasons = {
            error: 'ניגון VLC הסתיים בעקבות שגיאה.',
            closed: 'חלון VLC נסגר.',
            'time-limit': 'ניגון VLC הגיע למגבלת הזמן של ההפעלה הניסיונית.',
            'continuation-unverified': 'חלון VLC הסתיים וההמשך האוטומטי לא אומת.',
          };
          show({ message: (reasons[state ?? ''] ?? 'ניגון VLC הסתיים.') + ' אפשר לחזור לדפדפן מהזמן שנבחר.' });
        }
        return;
      }
      show({ message: state === 'opening' ? 'פותח נגן VLC מקומי…' : 'נגן VLC מקומי · 1× (ניסיוני)' });
    } catch {
      if (session !== current) return;
      show({ message: 'החיבור לנגן המקומי אבד. אפשר לנסות לחזור לדפדפן.' });
    }
    timer = setTimeout(() => void poll(current), 2500);
  }

  /** @param {string} pairCode */
  async function open(pairCode) {
    const { camera, at } = selection();
    if (opening || session) return;
    if (
      !/^device-[a-f0-9]{24}$/.test(camera ?? '') ||
      at === undefined ||
      !Number.isSafeInteger(at) ||
      at * 1000 > Date.now() - 900000
    ) {
      show({ message: 'בחרו הקלטה מלפני 15 דקות לפחות במצלמה הנתמכת.' });
      return;
    }
    const key = pairCode.trim();
    if (!/^[a-f0-9]{48}$/.test(key)) {
      show({ message: 'הדביקו את קוד הצימוד של הנגן המקומי.' });
      return;
    }
    const attempt = ++revision;
    opening = true;
    show({ opening });
    try {
      const { state, handoff } = await command('/status?handoff=1', key);
      if (attempt !== revision) return;
      if (handoff !== 1) throw new Error('עדכנו את רכיב VLC המקומי לפני העברת הניגון.');
      if (state === 'opened' || state === 'opening') throw new Error('כבר פתוח נגן VLC מקומי.');
      const operation = crypto.randomUUID().replaceAll('-', '');
      const restore = beforeOpen(at);
      /** @type {Session} */
      const current = { operation, key, at, restore };
      session = current;
      show({ session: true });
      const { id } = await command('/open', key, { camera, at, operation });
      if (session !== current || current.closing) return;
      if (!/^[a-f0-9]{32}$/.test(id ?? '')) throw new Error('רכיב VLC החזיר מזהה הפעלה שגוי.');
      current.id = id;
      void poll(current);
    } catch (error) {
      if (attempt !== revision) return;
      if (session) await restoreBrowser(session, undefined, 'פתיחת VLC נכשלה. הניגון חזר לדפדפן.');
      else {
        const { name, message } = /** @type {Error} */ (error);
        const missing = name === 'TypeError' || name === 'TimeoutError';
        show({
          message: missing ? 'הרכיב המקומי אינו זמין. הפעילו אותו במחשב ובדקו שמותקן VLC x64 הנתמך.' : message,
        });
      }
    } finally {
      if (attempt === revision) {
        opening = false;
        show({ opening });
      }
    }
  }

  /** @param {Session | undefined} current @param {number} [at] @param {string} [message] */
  async function restoreBrowser(current, at, message = 'נגן דפדפן') {
    if (!current || current.closing) return;
    current.closing = true;
    show({ closing: true });
    try {
      if (!current.finished) {
        const reply = await command('/stop', current.key, { operation: current.operation });
        if (reply.state !== 'ready') throw new Error('Missing stop acknowledgement');
      }
      if (session !== current) return;
      clear();
      show({ message });
      current.restore(at);
    } catch {
      if (session === current)
        show({ message: 'שחרור קורא VLC לא אושר. הפעילו את הרכיב המקומי ונסו שוב לחזור לדפדפן.' });
    } finally {
      current.closing = false;
      show({ closing: false });
    }
  }

  function clear() {
    ++revision;
    clearTimeout(timer);
    session = undefined;
    opening = false;
    show({ opening, session: false, recoverable: false });
  }
  return {
    /** @type {NativeActions} */
    actions: {
      open,
      back: () => restoreBrowser(session),
      recover: () => restoreBrowser(session, session?.recoveryAt),
    },
    active: () => opening || Boolean(session),
    /** @param {boolean} offered */
    enable(offered) {
      show({ offered });
    },
    /** @returns {Promise<unknown> | undefined} */
    close() {
      const previous = session;
      clear();
      return previous && command('/stop', previous.key, { operation: previous.operation }, true).catch(() => {});
    },
  };
}
