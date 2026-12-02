const broker = 'http://127.0.0.1:40945';

export function bindNativeArchive(root, { selection, beforeOpen, resume }) {
  const panel = root.querySelector('.archive-native-option');
  if (!panel || location.origin !== 'http://127.0.0.1:38737') {
    return { active: () => false, enable() {}, close() {} };
  }
  const pair = panel.querySelector('.archive-native-pair');
  const open = panel.querySelector('.archive-native-open');
  const back = panel.querySelector('.archive-native-return');
  const recover = panel.querySelector('.archive-native-recover');
  const status = panel.querySelector('.archive-native-status');
  const sourceTime = new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium',
  });
  let session, timer, opening = false, revision = 0;

  async function command(path, key, body, keepalive = false) {
    const response = await fetch(broker + path, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'omit', redirect: 'error', keepalive,
      signal: AbortSignal.timeout(7000),
      headers: { 'X-HomeHub-Archive-Pair': key, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(response.status === 403 ? 'קוד הצימוד לא התקבל.' :
      response.status === 409 ? 'כבר פתוח נגן VLC מקומי.' : 'לא ניתן לפתוח את ההקלטה ב־VLC.');
    return response.json();
  }

  async function poll(current) {
    if (session !== current) return;
    try {
      const { state, recoveryAt } = await command('/status?id=' + current.id, current.key);
      if (session !== current) return;
      if (['ended', 'closed', 'time-limit', 'error', 'ready'].includes(state)) {
        current.finished = true;
        if (state === 'error' && Number.isSafeInteger(recoveryAt) && recoveryAt > current.at && recoveryAt * 1000 <= Date.now()) {
          current.recoveryAt = recoveryAt;
          recover.hidden = false;
          status.textContent = 'ניגון VLC נעצר. הזמן האחרון שדווח מההקלטה הוא ' + sourceTime.format(recoveryAt * 1000) + '.';
        } else {
          const reasons = {
            error: 'ניגון VLC הסתיים בעקבות שגיאה.',
            closed: 'חלון VLC נסגר.',
            'time-limit': 'ניגון VLC הגיע למגבלת הזמן של ההפעלה הניסיונית.',
          };
          status.textContent = (reasons[state] ?? 'ניגון VLC הסתיים.') + ' אפשר לחזור לדפדפן מהזמן שנבחר.';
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
    if (!/^device-[a-f0-9]{24}$/.test(camera ?? '') || !Number.isSafeInteger(at) || at * 1000 > Date.now() - 900000) {
      status.textContent = 'בחרו הקלטה מלפני 15 דקות לפחות במצלמה הנתמכת.';
      return;
    }
    const key = pair.value.trim();
    if (!/^[a-f0-9]{48}$/.test(key)) { status.textContent = 'הדביקו את קוד הצימוד של הנגן המקומי.'; return; }
    const attempt = ++revision;
    opening = true;
    open.disabled = true;
    try {
      const { state } = await command('/status', key);
      if (attempt !== revision) return;
      if (state === 'opened' || state === 'opening') throw new Error('כבר פתוח נגן VLC מקומי.');
      beforeOpen();
      const { id } = await command('/open', key, { camera, at });
      if (attempt !== revision) {
        await command('/stop', key, { id }, true);
        return;
      }
      session = { id, key, at };
      back.hidden = false;
      void poll(session);
    } catch (error) {
      if (attempt === revision) status.textContent = error.name === 'TypeError' || error.name === 'TimeoutError'
        ? 'הרכיב המקומי אינו זמין. הפעילו אותו במחשב ובדקו שמותקן VLC x64 הנתמך.' : error.message;
    } finally {
      if (attempt === revision) {
        opening = false;
        open.disabled = Boolean(session);
      }
    }
  });

  async function returnToBrowser(useRecovery) {
    const current = session;
    if (!current) return;
    back.disabled = recover.disabled = true;
    try {
      if (!current.finished) await command('/stop', current.key, { id: current.id });
      if (session !== current) return;
      clear();
      status.textContent = 'נגן דפדפן';
      resume(useRecovery ? current.recoveryAt : current.at);
    } catch {
      status.textContent = 'סגרו את חלון VLC לפני חזרה לדפדפן.';
    } finally { back.disabled = recover.disabled = false; }
  }
  back.addEventListener('click', () => void returnToBrowser(false));
  recover.addEventListener('click', () => void returnToBrowser(true));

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
    enable(value) { panel.hidden = !value; },
    close() {
      const previous = session;
      clear();
      return previous && command('/stop', previous.key, { id: previous.id }, true).catch(() => {});
    },
  };
}
