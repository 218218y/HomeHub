import { readJson } from './bounded-json.js';

/**
 * What the local VLC part answers.
 * @typedef {{state?: string, recoveryAt?: number, handoff?: number, id?: string}} Reply
 * @typedef {{
 *   operation: string, key: string, at: number, restore: (at?: number) => void,
 *   id?: string | undefined, recoveryAt?: number, finished?: boolean, closing?: boolean
 * }} Session
 */

/**
 * @param {Element} root
 * @param {{
 *   selection: () => {camera?: string | undefined, at?: number | undefined},
 *   beforeOpen: (at: number) => (at?: number) => void,
 *   endpoint?: {origin: string, broker: string} | null
 * }} options
 */
export function bindNativeArchive(root, { selection, beforeOpen, endpoint }) {
  /** @type {HTMLElement | null} */
  const panel = root.querySelector('.archive-native-option');
  const broker = endpoint?.broker;
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(broker ?? '')?.[1]);
  if (
    !panel ||
    endpoint?.origin !== location.origin ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    broker === location.origin
  ) {
    return { active: () => false, enable(/** @type {boolean} */ _value) {}, close: () => undefined };
  }
  const pair = /** @type {HTMLInputElement} */ (panel.querySelector('.archive-native-pair'));
  const open = /** @type {HTMLButtonElement} */ (panel.querySelector('.archive-native-open'));
  const back = /** @type {HTMLButtonElement} */ (panel.querySelector('.archive-native-return'));
  const recover = /** @type {HTMLButtonElement} */ (panel.querySelector('.archive-native-recover'));
  const status = /** @type {HTMLElement} */ (panel.querySelector('.archive-native-status'));
  const sourceTime = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem',
    dateStyle: 'short',
    timeStyle: 'medium',
  });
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
          recover.hidden = false;
          status.textContent =
            'ניגון VLC נעצר. הזמן האחרון שדווח מההקלטה הוא ' + sourceTime.format(recoveryAt * 1000) + '.';
        } else {
          /** @type {Partial<Record<string, string>>} */
          const reasons = {
            error: 'ניגון VLC הסתיים בעקבות שגיאה.',
            closed: 'חלון VLC נסגר.',
            'time-limit': 'ניגון VLC הגיע למגבלת הזמן של ההפעלה הניסיונית.',
            'continuation-unverified': 'חלון VLC הסתיים וההמשך האוטומטי לא אומת.',
          };
          status.textContent = (reasons[state ?? ''] ?? 'ניגון VLC הסתיים.') + ' אפשר לחזור לדפדפן מהזמן שנבחר.';
        }
        return;
      }
      status.textContent = state === 'opening' ? 'פותח נגן VLC מקומי…' : 'נגן VLC מקומי · 1× (ניסיוני)';
    } catch {
      if (session !== current) return;
      status.textContent = 'החיבור לנגן המקומי אבד. אפשר לנסות לחזור לדפדפן.';
    }
    timer = setTimeout(() => void poll(current), 2500);
  }

  open.addEventListener('click', async () => {
    const { camera, at } = selection();
    if (opening || session) return;
    if (
      !/^device-[a-f0-9]{24}$/.test(camera ?? '') ||
      at === undefined ||
      !Number.isSafeInteger(at) ||
      at * 1000 > Date.now() - 900000
    ) {
      status.textContent = 'בחרו הקלטה מלפני 15 דקות לפחות במצלמה הנתמכת.';
      return;
    }
    const key = pair.value.trim();
    if (!/^[a-f0-9]{48}$/.test(key)) {
      status.textContent = 'הדביקו את קוד הצימוד של הנגן המקומי.';
      return;
    }
    const attempt = ++revision;
    opening = true;
    open.disabled = true;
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
      back.hidden = false;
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
        status.textContent =
          name === 'TypeError' || name === 'TimeoutError'
            ? 'הרכיב המקומי אינו זמין. הפעילו אותו במחשב ובדקו שמותקן VLC x64 הנתמך.'
            : message;
      }
    } finally {
      if (attempt === revision) {
        opening = false;
        open.disabled = Boolean(session);
      }
    }
  });

  /** @param {Session | undefined} current @param {number} [at] @param {string} [message] */
  async function restoreBrowser(current, at, message = 'נגן דפדפן') {
    if (!current || current.closing) return;
    current.closing = true;
    back.disabled = recover.disabled = true;
    try {
      if (!current.finished) {
        const reply = await command('/stop', current.key, { operation: current.operation });
        if (reply.state !== 'ready') throw new Error('Missing stop acknowledgement');
      }
      if (session !== current) return;
      clear();
      status.textContent = message;
      current.restore(at);
    } catch {
      if (session === current)
        status.textContent = 'שחרור קורא VLC לא אושר. הפעילו את הרכיב המקומי ונסו שוב לחזור לדפדפן.';
    } finally {
      current.closing = false;
      back.disabled = recover.disabled = false;
    }
  }
  back.addEventListener('click', () => void restoreBrowser(session));
  recover.addEventListener('click', () => void restoreBrowser(session, session?.recoveryAt));

  function clear() {
    ++revision;
    clearTimeout(timer);
    session = undefined;
    opening = false;
    open.disabled = false;
    back.hidden = recover.hidden = true;
  }
  return {
    active: () => opening || Boolean(session),
    /** @param {boolean} value */
    enable(value) {
      panel.hidden = !value;
    },
    /** @returns {Promise<unknown> | undefined} */
    close() {
      const previous = session;
      clear();
      return previous && command('/stop', previous.key, { operation: previous.operation }, true).catch(() => {});
    },
  };
}
