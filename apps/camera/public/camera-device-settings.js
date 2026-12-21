import { readJson } from './bounded-json.js';
import { checked, decodePowerState } from './camera-http.js';

const labels = {
  surveillance: ['ניטור ביתי (Home Surveillance)', 'זיהוי אירועים במצלמה'],
  motionTracking: ['מעקב אחר תנועה', 'מעקב אוטומטי אחר תנועה בתמונה'],
  humanTracking: ['מעקב אחר אנשים', 'מעקב אוטומטי אחר אנשים'],
  indicatorLight: ['נורית חיווי', 'נורית המצב הפיזית של המצלמה'],
  timeWatermark: ['חותמת תאריך ושעה', 'הצגת השעה על התמונה'],
  wideDynamicRange: ['טווח דינמי רחב', 'שיפור התמונה בתאורה עם ניגודיות גבוהה'],
  lowLightColor: ['תמונה צבעונית בתאורה חלשה', 'מצב צבע בתנאי תאורה חלשה'],
  distortionCorrection: ['תיקון עיוות תמונה', 'תיקון עיוותי העדשה'],
  aiFrame: ['מסגרת זיהוי', 'הצגת מסגרת סביב עצמים שזוהו'],
};

export function cameraDeviceSettings(dialog, mount, isAllowed, togglePower) {
  const [name, status, fields, power, refresh] = ['name', 'status', 'fields', 'power', 'refresh']
    .map(suffix => dialog.querySelector('#camera-device-settings-' + suffix));
  let current;
  async function request(camera, action, change, lifetime) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(28000)]);
    const response = await checked(fetch(`${mount}/api/devices/${camera.id}/${action}`, {
      signal, cache: 'no-store',
      ...(change && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Camera-Action': action }, body: JSON.stringify(change) }),
    }));
    return readJson(response, signal, 8192);
  }
  const valid = state => state && state === current && dialog.open && isAllowed(state.camera);
  async function load(state) {
    if (!valid(state) || state.busy) return;
    state.busy = true;
    refresh.disabled = power.disabled = true;
    fields.replaceChildren();
    status.textContent = 'קורא הגדרות מהמצלמה…';
    const signal = state.lifetime.signal;
    const [settings, powerState] = await Promise.allSettled([
      request(state.camera, 'settings', undefined, signal),
      request(state.camera, 'power', undefined, signal).then(decodePowerState),
    ]);
    if (!valid(state)) return;
    status.textContent = settings.status === 'rejected' ? settings.reason.message : '';
    if (settings.status === 'fulfilled') {
      for (const [key, [label, detail]] of Object.entries(labels)) {
        const value = settings.value?.values?.[key];
        if (typeof value !== 'boolean') continue;
        const row = document.createElement('label');
        row.className = 'setting-switch';
        const copy = document.createElement('span');
        copy.className = 'setting-switch-copy';
        const title = document.createElement('strong');
        title.textContent = label;
        const description = document.createElement('small');
        description.id = `camera-setting-${key}-detail`;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('role', 'switch');
        input.setAttribute('aria-label', label);
        input.setAttribute('aria-describedby', description.id);
        input.name = key;
        input.checked = value;
        const writable = settings.value.writable?.includes(key) === true;
        input.disabled = !writable;
        description.textContent = writable ? detail : `${detail} · לקריאה בלבד`;
        row.dataset.readonly = String(!writable);
        if (writable) input.addEventListener('change', () => void change(state, key, input, value));
        copy.append(title, description);
        row.append(copy, input);
        fields.append(row);
      }
      if (!fields.childElementCount) status.textContent = 'לא התקבלו הגדרות שניתן לאמת במצלמה זו.';
    }
    power.hidden = false;
    power.textContent = powerState.status === 'fulfilled'
      ? powerState.value.on ? 'כבה מצלמה' : 'הפעל מצלמה' : 'בדוק מצב הפעלה';
    state.busy = refresh.disabled = power.disabled = false;
  }
  async function change(state, setting, input, expected) {
    const on = input.checked;
    input.checked = expected;
    if (!valid(state) || state.busy) return;
    state.busy = true;
    refresh.disabled = power.disabled = true;
    for (const field of fields.querySelectorAll('input')) field.disabled = true;
    let message;
    try {
      const result = await request(state.camera, 'settings', { setting, expected, on }, state.lifetime.signal);
      if (result?.values?.[setting] !== on) throw new Error('השינוי לא אומת במצלמה.');
    } catch (error) { message = error.message; }
    if (!valid(state)) return;
    state.busy = false;
    await load(state);
    if (valid(state)) {
      if (message) status.textContent = message;
      (fields.querySelector(`input[name="${setting}"]:enabled`) ?? refresh).focus({ preventScroll: true });
    }
  }
  refresh.addEventListener('click', () => { if (current) void load(current); });
  power.addEventListener('click', async () => {
    const state = current;
    if (!valid(state) || state.busy) return;
    state.busy = true;
    refresh.disabled = power.disabled = true;
    for (const field of fields.querySelectorAll('input')) field.disabled = true;
    try { await togglePower(state.camera); }
    finally { state.busy = false; if (valid(state)) await load(state); }
  });
  dialog.addEventListener('close', () => {
    current?.lifetime.abort();
    current = undefined;
  });
  return {
    open(camera) {
      if (!isAllowed(camera) || dialog.open) return;
      current = { camera, lifetime: new AbortController(), busy: false };
      name.textContent = camera.name;
      power.hidden = true;
      dialog.showModal();
      void load(current);
    },
    close() { if (dialog.open) dialog.close(); },
  };
}
