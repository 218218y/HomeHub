import { readJson } from './bounded-json.js';
import { checked, decodePowerState } from './camera-http.js';

const labels = {
  surveillance: 'ניטור ביתי (Home Surveillance)',
  motionTracking: 'מעקב אחר תנועה',
  humanTracking: 'מעקב אחר אנשים',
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
      for (const [key, label] of Object.entries(labels)) {
        const value = settings.value?.values?.[key];
        if (typeof value !== 'boolean') continue;
        const row = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.name = key;
        input.checked = value;
        const writable = settings.value.writable?.includes(key) === true;
        input.disabled = !writable;
        if (writable) input.addEventListener('change', () => void change(state, key, input, value));
        row.append(input, writable ? label : `${label} · לקריאה בלבד`);
        fields.append(row);
      }
      if (!fields.childElementCount) status.textContent = 'לא התקבלו הגדרות ניטור או מעקב שניתן לאמת במצלמה זו.';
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
