const $ = (selector, root = document) => root.querySelector(selector);
const panel = $('#panel');
const panelBody = $('#panel-body');
const note = $('#notice');
const panelNote = $('#panel-note');
const cards = new Map();
const pending = new Set();
const weekdays = [[6, 'א׳'], [0, 'ב׳'], [1, 'ג׳'], [2, 'ד׳'], [3, 'ה׳'], [4, 'ו׳'], [5, 'שבת']];
const errors = {
  offline: 'המכשיר אינו זמין כרגע.',
  busy: 'המכשיר מטפל בפעולה אחרת. נסו שוב בעוד רגע.',
  token: 'הדגם דורש מפתח Switcher כדי לשלוח פקודות.',
  unsupported: 'הפעולה אינה זמינה בדגם הזה.',
  schedule_read: 'קריאת התזמונים מהמתג נכשלה.',
  schedule_changed: 'רשימת התזמונים השתנתה. יש לרענן אותה לפני ביצוע פעולה.',
  schedule_duplicate: 'תזמון עם הימים והשעות האלה כבר קיים.',
  auto_shutdown_read: 'קריאת זמן הכיבוי מהשקע נכשלה.',
  auto_shutdown_changed: 'זמן הכיבוי השתנה בשקע. יש לרענן לפני שמירה.',
  invalid: 'בדקו שהשדות מלאים והערכים תקינים.',
  network: 'לא ניתן לקבל תשובה מהשירות המקומי.',
};
const results = {
  verified: 'הפעולה אומתה מול המכשיר.',
  unverified: 'לא ניתן היה לאמת את תוצאת הפעולה. בדקו את מצב המכשיר לפני ניסיון נוסף.',
};
const actionLabels = { on: 'הפעלה', off: 'כיבוי', timer: 'הפעלה עם טיימר',
  schedule_add: 'הוספת תזמון למכשיר', schedule_delete: 'מחיקת תזמון מהמכשיר',
  schedule_enable: 'הפעלת תזמון במכשיר', schedule_disable: 'השבתת תזמון במכשיר',
  auto_shutdown_set: 'הגדרת כיבוי אוטומטי בשקע', auto_shutdown_disable: 'ביטול כיבוי אוטומטי בשקע' };
let state = { devices: [], discovery: 'starting' };
let connected = false;
let filter = 'all';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function message(target, text = '', error = false) {
  target.textContent = text;
  target.hidden = !text;
  target.dataset.error = String(error);
}

async function api(path, method = 'GET', body) {
  let response;
  try {
    response = await fetch('/api/' + path, {
      method,
      headers: body && { 'Content-Type': 'application/json', 'X-Switcher-Client': 'web' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(16000),
    });
  } catch {
    throw new Error(errors.network);
  }
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new Error(errors[detail] || (response.status === 422 ? errors.invalid : errors.network));
  }
  return response.json();
}

function openPanel(title) {
  $('#panel-title').textContent = title;
  panelBody.replaceChildren();
  message(panelNote);
  if (!panel.open) panel.showModal();
}

function busyButton(button, task) {
  return async event => {
    event.preventDefault();
    button.disabled = true;
    message(panelNote);
    try {
      await task();
    } catch (error) {
      message(panelNote, error.message, true);
    } finally {
      button.disabled = false;
    }
  };
}

async function power(device, on, minutes, target = note) {
  if (pending.has(device.id)) return;
  pending.add(device.id);
  render();
  message(target, on ? 'שולח פקודת הפעלה…' : 'שולח פקודת כיבוי…');
  try {
    const { result } = await api(`devices/${device.id}/power`, 'POST', { on, minutes });
    message(target, results[result], result !== 'verified');
  } catch (error) {
    message(target, error.message, true);
  } finally {
    pending.delete(device.id);
    render();
  }
}

function edit(device) {
  openPanel('הגדרות מכשיר');
  const form = element('form', undefined, 'fields');
  const alias = field(form, 'שם לתצוגה', 'text', device.alias, 70);
  alias.placeholder = device.name;
  const room = field(form, 'חדר', 'text', device.room, 45);
  const favoriteLabel = element('label', undefined, 'check');
  const favorite = element('input');
  favorite.type = 'checkbox';
  favorite.checked = Boolean(device.favorite);
  favoriteLabel.append(favorite, 'מועדף');
  const save = element('button', 'שמירה', 'primary');
  form.append(favoriteLabel, save);
  form.addEventListener('submit', busyButton(save, async () => {
    await savePreferences(device.id, alias.value, room.value, favorite.checked);
    panel.close();
  }));
  panelBody.append(form);
  if (device.auto_shutdown) autoShutdown(device);
}

function autoShutdown(device) {
  const container = element('fieldset', undefined, 'auto-shutdown');
  container.append(element('legend', 'כיבוי אוטומטי אחרי הדלקה'));
  panelBody.append(container);
  const form = element('form', undefined, 'fields');
  const report = element('p', 'קורא את ההגדרה מהשקע…', 'setting-state');
  report.setAttribute('role', 'status');
  const toggle = element('label', undefined, 'check');
  const enabled = element('input');
  enabled.type = 'checkbox';
  toggle.append(enabled, 'כיבוי אוטומטי פעיל');
  form.append(report, toggle);
  const minutes = field(form, 'דקות מהדלקה', 'number', 61);
  minutes.required = true;
  minutes.min = 1;
  minutes.max = 1440;
  minutes.step = 1;
  const actions = element('div', undefined, 'schedule-actions');
  const save = element('button', 'שמירה בשקע', 'primary');
  const refresh = element('button', 'רענון');
  refresh.type = 'button';
  actions.append(save, refresh);
  form.append(actions);
  container.append(form);
  const endpoint = `devices/${device.id}/auto-shutdown`;
  let seconds;
  function render(reported) {
    seconds = reported;
    const known = Number.isInteger(reported);
    enabled.disabled = save.disabled = !known;
    enabled.checked = known && reported > 0;
    if (enabled.checked) minutes.value = Math.ceil(reported / 60);
    minutes.disabled = !enabled.checked;
    report.textContent = !known ? 'מצב הכיבוי טרם נקרא' : reported === 0 ? 'ללא הגבלת זמן' :
      `מוגדר בשקע · ${Math.floor(reported / 60)} דקות${reported % 60 ? ' ו־' + reported % 60 + ' שניות' : ''}`;
  }
  async function refreshSetting() {
    render(null);
    report.textContent = 'קורא את ההגדרה מהשקע…';
    refresh.disabled = true;
    try {
      render((await api(endpoint)).seconds);
    } catch (error) {
      report.textContent = error.message;
    } finally { refresh.disabled = false; }
  }
  enabled.onchange = () => { minutes.disabled = !enabled.checked; };
  refresh.onclick = refreshSetting;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!Number.isInteger(seconds) || save.disabled) return;
    const value = enabled.checked ? minutes.valueAsNumber : 0;
    enabled.disabled = minutes.disabled = save.disabled = refresh.disabled = true;
    message(panelNote);
    try {
      const response = await api(endpoint, 'PATCH', { minutes: value, expected_seconds: seconds });
      render(response.seconds);
      if (container.isConnected) message(panelNote, results[response.result], response.result !== 'verified');
    } catch (error) {
      render(null);
      report.textContent = error.message;
    } finally { refresh.disabled = false; }
  });
  void refreshSetting();
}

function field(form, title, type, value = '', maxLength) {
  const label = element('label', title);
  const input = element('input');
  input.type = type;
  input.value = value;
  if (maxLength) input.maxLength = maxLength;
  label.append(input);
  form.append(label);
  return input;
}

function savePreferences(id, alias, room, favorite) {
  return api(`devices/${id}/preferences`, 'PATCH', { alias, room, favorite });
}

function timer(device) {
  openPanel('טיימר במכשיר');
  const form = element('form', undefined, 'fields');
  const minutes = field(form, 'משך ההפעלה בדקות', 'number', 30);
  minutes.required = true;
  minutes.min = 1;
  minutes.max = 180;
  const start = element('button', 'הפעלה עם טיימר', 'primary');
  form.append(start);
  form.addEventListener('submit', busyButton(start,
    () => power(device, true, minutes.valueAsNumber, panelNote)));
  panelBody.append(form);
}

async function schedules(device) {
  openPanel('תזמונים במכשיר');
  const endpoint = `devices/${device.id}/schedules`;
  const content = element('div');
  panelBody.append(content);
  const renderList = async (focusSlot) => {
    content.replaceChildren(element('p', 'קורא תזמונים מהמכשיר…'));
    try {
      const { items, revision } = await api(endpoint);
      const list = element('ul', undefined, 'schedule-list');
      for (const item of items) {
        const row = element('li');
        const label = element('div');
        const time = element('strong', `${item.start} – ${item.end}`);
        time.dir = 'ltr';
        const days = weekdays.filter(([id]) => item.days.includes(id)).map(([, name]) => name).join(' · ');
        label.append(time, element('small', days || 'חד־פעמי'));
        const toggle = element('button', undefined, 'schedule-toggle');
        toggle.type = 'button';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-checked', String(item.enabled));
        toggle.setAttribute('aria-label', `תזמון ${item.start} עד ${item.end} · ${days || 'חד־פעמי'}`);
        toggle.dataset.slot = item.id;
        const track = element('span', undefined, 'switch-track');
        track.setAttribute('aria-hidden', 'true');
        toggle.append(track, element('span', item.enabled ? 'פעיל' : 'מושבת'));
        toggle.addEventListener('click', busyButton(toggle, async () => {
          const { result } = await api(`${endpoint}/${item.id}`, 'PATCH', { revision, enabled: !item.enabled });
          await renderList(item.id);
          message(panelNote, results[result], result !== 'verified');
        }));
        const remove = element('button', 'מחיקה');
        remove.type = 'button';
        remove.setAttribute('aria-label', `מחיקת התזמון ${item.start} עד ${item.end}`);
        remove.addEventListener('click', busyButton(remove, async () => {
          if (!confirm(`למחוק מהמכשיר את התזמון ${item.start}–${item.end} (${days || 'חד־פעמי'})?`)) return;
          const { result } = await api(`${endpoint}/${item.id}`, 'DELETE', { revision });
          await renderList();
          message(panelNote, results[result], result !== 'verified');
        }));
        const controls = element('div', undefined, 'schedule-actions');
        controls.append(toggle, remove);
        row.append(label, controls);
        list.append(row);
      }
      const details = element('details');
      details.append(element('summary', 'תזמון שבועי חדש'));
      const form = element('form', undefined, 'fields');
      const times = element('div', undefined, 'time-fields');
      const start = field(times, 'שעת הפעלה', 'time');
      const end = field(times, 'שעת כיבוי', 'time');
      start.required = end.required = true;
      const select = element('fieldset', undefined, 'days');
      select.append(element('legend', 'ימים'));
      for (const [id, name] of weekdays) {
        const label = element('label');
        const check = element('input');
        check.type = 'checkbox';
        check.value = id;
        label.append(check, name);
        select.append(label);
      }
      const save = element('button', 'שמירה במכשיר', 'primary');
      form.append(times, select, save);
      form.addEventListener('submit', busyButton(save, async () => {
        const days = Array.from(select.querySelectorAll('input:checked'), input => Number(input.value));
        if (!days.length || start.value === end.value) throw new Error('בחרו ימים ושעות הפעלה וכיבוי שונות.');
        const selectedDays = weekdays.filter(([id]) => days.includes(id)).map(([, name]) => name).join(' · ');
        if (!confirm(`לשמור במכשיר הפעלה ב־${start.value} וכיבוי ב־${end.value}${end.value < start.value ? ' ביום הבא' : ''} בימים ${selectedDays}?`)) return;
        const { result } = await api(endpoint, 'POST', { start: start.value, end: end.value, days, revision });
        await renderList();
        message(panelNote, results[result], result !== 'verified');
      }));
      details.append(form);
      const refresh = element('button', 'רענון תזמונים');
      refresh.addEventListener('click', renderList);
      content.replaceChildren(items.length ? list : element('p', 'אין תזמונים שמורים במכשיר.'), details, refresh);
      if (typeof focusSlot === 'string') $(`[data-slot="${focusSlot}"]`, content)?.focus();
    } catch (error) {
      const retry = element('button', 'ניסיון נוסף');
      retry.addEventListener('click', renderList);
      content.replaceChildren(element('p', error.message), retry);
    }
  };
  await renderList();
}

function addCard(id) {
  const card = $('#card').content.firstElementChild.cloneNode(true);
  const current = () => state.devices.find(device => device.id === id);
  $('.power', card).addEventListener('click', () => power(current(), current().state !== 'on'));
  $('.timer', card).addEventListener('click', () => timer(current()));
  $('.schedules', card).addEventListener('click', () => schedules(current()));
  $('.edit', card).addEventListener('click', () => edit(current()));
  $('.favorite', card).addEventListener('click', async () => {
    const device = current();
    try {
      await savePreferences(id, device.alias, device.room, !device.favorite);
    } catch (error) {
      message(note, error.message, true);
    }
  });
  cards.set(id, card);
  return card;
}

function render() {
  const visible = state.devices.filter(device => filter === 'all' ||
    (filter === 'on' && connected && device.online && device.state === 'on') ||
    (filter === 'favorite' && device.favorite));
  const live = connected ? state.devices.filter(device => device.online) : [];
  const measured = live.filter(device => typeof device.watts === 'number');
  $('#total').textContent = connected ? state.devices.length : '—';
  $('#active').textContent = connected ? live.filter(device => device.state === 'on').length : '—';
  $('#watts').textContent = measured.length ? measured.reduce((sum, device) => sum + device.watts, 0) + ' W' : '—';
  const listening = connected && state.discovery === 'listening';
  const label = !connected ? 'מנותק' : listening ? 'מחובר' : 'ממתין לגילוי';
  if ($('#connection').textContent !== label) $('#connection').textContent = label;
  $('#connection-badge').title = !connected ? 'השירות המקומי אינו מחובר' :
    listening ? 'שירות הגילוי מאזין ברשת המקומית' : 'ממתין למאזין הגילוי';
  document.body.dataset.connected = String(connected && state.discovery === 'listening');
  $('#empty').hidden = visible.length > 0;
  $('#empty-title').textContent = !connected ? 'ממתין לשירות המקומי' :
    state.devices.length ? 'אין מכשירים בתצוגה זו' : 'ממתין לגילוי מכשירים';
  $('#empty-copy').textContent = !connected ? 'החיבור יתחדש אוטומטית כשהשירות יהיה זמין.' :
    state.devices.length ? 'בחרו סינון אחר כדי להציג מכשירים נוספים.' :
      'כאשר יתקבל עדכון ראשון ממתג Switcher ברשת המקומית, הוא יופיע כאן.';
  let position = 0;
  for (const device of state.devices) {
    const card = cards.get(device.id) || addCard(device.id);
    const holder = $('#devices');
    if (holder.children[position] !== card) holder.insertBefore(card, holder.children[position] || null);
    position += 1;
    card.hidden = !visible.includes(device);
    const online = connected && device.online;
    const busy = device.busy || pending.has(device.id);
    const current = online ? device.state : null;
    card.dataset.state = current || (online ? 'unknown' : 'offline');
    $('.device-name', card).textContent = device.alias || device.name;
    $('.meta', card).textContent = [device.room, device.model].filter(Boolean).join(' · ');
    $('.state', card).textContent = !online ? 'לא זמין' : busy ? 'פעולה בתהליך' :
      device.auth_required ? 'נדרש מפתח Switcher' : current === 'on' ? 'פעיל' :
        current === 'off' ? 'כבוי' : 'מצב לא ידוע';
    $('.reading-value', card).textContent = online && device.watts !== null ? device.watts + ' W' : '';
    $('.countdown', card).textContent = online && current === 'on' && device.remaining && device.remaining !== '00:00:00'
      ? `נותרו ${device.remaining} לפי העדכון האחרון` : '';
    const button = $('.power', card);
    button.hidden = !device.power;
    button.disabled = !online || !current || busy;
    button.textContent = current === 'on' ? '⏻ כיבוי' : '⏻ הפעלה';
    button.classList.toggle('primary', current !== 'on');
    $('.timer', card).hidden = !device.timer;
    $('.timer', card).disabled = !online || busy;
    $('.schedules', card).hidden = !device.schedules;
    $('.schedules', card).disabled = !online || busy;
    $('.edit', card).disabled = !connected;
    const favorite = $('.favorite', card);
    favorite.disabled = !connected;
    favorite.setAttribute('aria-pressed', String(Boolean(device.favorite)));
    favorite.textContent = device.favorite ? '★' : '☆';
  }
}

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    for (const item of document.querySelectorAll('[data-filter]')) {
      item.setAttribute('aria-pressed', String(item === button));
    }
    render();
  });
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('#theme').textContent = theme === 'light' ? 'מצב כהה' : 'מצב בהיר';
}
setTheme(localStorage.getItem('switcher-theme') || 'dark');
$('#theme').addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  setTheme(theme);
  localStorage.setItem('switcher-theme', theme);
});

$('#history').addEventListener('click', async () => {
  openPanel('יומן פעולות');
  try {
    const events = await api('history');
    const list = element('ul', undefined, 'history-list');
    for (const item of events) {
      const when = new Date(item.at * 1000).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' });
      list.append(element('li', [when, item.name, actionLabels[item.action],
        item.result === 'verified' ? 'אומת' : 'לא אומת'].join(' · ')));
    }
    panelBody.append(events.length ? list : element('p', 'עדיין אין פעולות ביומן.'));
  } catch (error) {
    message(panelNote, error.message, true);
  }
});

$('#diagnostics').addEventListener('click', async () => {
  openPanel('אבחון חיבור');
  try {
    const detail = await api('diagnostics');
    panelBody.append(element('p', `מכשירים שזוהו: ${detail.devices.length}`),
      element('p', `האזנה לגילוי: ${detail.discovery === 'listening' ? 'פעילה' : 'ממתינה'}`));
    const download = element('button', 'הורדת דוח');
    download.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: 'application/json' }));
      const link = element('a');
      link.href = url;
      link.download = 'switcher-diagnostics.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    panelBody.append(download);
  } catch (error) {
    message(panelNote, error.message, true);
  }
});

const events = new EventSource('/api/events');
events.onmessage = event => {
  connected = true;
  state = JSON.parse(event.data);
  render();
};
events.onerror = () => {
  connected = false;
  render();
};
