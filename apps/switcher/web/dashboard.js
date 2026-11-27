const $ = (selector, root = document) => root.querySelector(selector);
const mount = location.pathname.startsWith('/apps/switcher/') ? '/apps/switcher' : '';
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
  schedule_clock_gap: 'השעה שנבחרה אינה קיימת ביום מעבר השעון בישראל.',
  state_read: 'קריאת מצב מהמכשיר נכשלה. אפשר לנסות שוב.',
  storage_unavailable: 'האחסון המקומי אינו זמין. הפעולה לא נשלחה.',
  auto_shutdown_read: 'קריאת זמן הכיבוי מהשקע נכשלה.',
  auto_shutdown_changed: 'זמן הכיבוי השתנה בשקע. יש לרענן לפני שמירה.',
  invalid: 'בדקו שהשדות מלאים והערכים תקינים.',
  network: 'לא ניתן לקבל תשובה מהשירות המקומי.',
};
const results = {
  verified: 'הפעולה אומתה מול המכשיר.',
  failed: 'השליחה נכשלה לפני שהפקודה התקבלה במכשיר.',
  pending: 'האימות עדיין בתהליך.',
  unverified: 'לא ניתן היה לאמת את תוצאת הפעולה. בדקו את מצב המכשיר לפני ניסיון נוסף.',
};
const actionLabels = { on: 'הפעלה', off: 'כיבוי', timer: 'הפעלה עם טיימר',
  schedule_add: 'הוספת תזמון למכשיר', schedule_delete: 'מחיקת תזמון מהמכשיר',
  schedule_enable: 'הפעלת תזמון במכשיר', schedule_disable: 'השבתת תזמון במכשיר',
  schedule_edit: 'עריכת תזמון במכשיר',
  auto_shutdown_set: 'הגדרת כיבוי אוטומטי בשקע', auto_shutdown_disable: 'ביטול כיבוי אוטומטי בשקע' };
let state = { devices: [], discovery: 'starting', alerts: [] };
let connected = false;
let filter = localStorage.getItem('switcher-filter') || 'all';
let activePanel;
const dateTime = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short',
});
const weekTime = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit',
});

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

async function api(path, method = 'GET', body, scope) {
  let response;
  try {
    const timeout = AbortSignal.timeout(16000);
    response = await fetch(mount + '/api/' + path, {
      method,
      headers: body && { 'Content-Type': 'application/json', 'X-Switcher-Client': 'web' },
      body: body && JSON.stringify(body),
      signal: method === 'GET' && scope ? AbortSignal.any([scope.signal, timeout]) : timeout,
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
  activePanel?.abort();
  const controller = new AbortController();
  activePanel = controller;
  $('#panel-title').textContent = title;
  panelBody.replaceChildren();
  message(panelNote);
  if (!panel.open) panel.showModal();
  return controller;
}

const isCurrent = scope => panel.open && scope === activePanel && !scope.signal.aborted;
function panelMessage(scope, text, error) {
  if (isCurrent(scope)) message(panelNote, text, error);
}
panel.addEventListener('close', () => { if (!panel.open) activePanel?.abort(); });

function busyButton(button, task) {
  const scope = activePanel;
  return async event => {
    event.preventDefault();
    button.disabled = true;
    panelMessage(scope, '');
    try {
      await task();
    } catch (error) {
      panelMessage(scope, error.message, true);
    } finally {
      button.disabled = false;
    }
  };
}

async function power(device, on, minutes, scope) {
  if (pending.has(device.id)) return;
  pending.add(device.id);
  render();
  const report = (text, error) => scope ? panelMessage(scope, text, error) : message(note, text, error);
  report(on ? 'שולח פקודת הפעלה…' : 'שולח פקודת כיבוי…');
  try {
    const { result } = await api(`devices/${device.id}/power`, 'POST', { on, minutes });
    report(results[result], result !== 'verified');
  } catch (error) {
    report(error.message, true);
  } finally {
    pending.delete(device.id);
    render();
  }
}

function edit(device) {
  const scope = openPanel('הגדרות מכשיר');
  const form = element('form', undefined, 'fields');
  const alias = field(form, 'שם לתצוגה', 'text', device.alias, 70);
  alias.placeholder = device.name;
  const room = field(form, 'חדר', 'text', device.room, 45);
  const save = element('button', 'שמירה', 'primary');
  form.append(save);
  form.addEventListener('submit', busyButton(save, async () => {
    await savePreferences(device.id, { alias: alias.value, room: room.value });
    if (isCurrent(scope)) panel.close();
  }));
  panelBody.append(form);
}

function autoShutdown(device) {
  const scope = openPanel('כיבוי אוטומטי בשקע');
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
  form.append(report, toggle, element('small', 'ההגדרה נשמרת בשקע ומשפיעה גם על הדלקות עתידיות. כיבוי בפועל בזמנים קצרים מ־61 דקות עדיין טעון אימות.'));
  const minutes = field(form, 'דקות מהדלקה', 'number', 61);
  minutes.required = true;
  minutes.min = 1;
  minutes.max = 1440;
  minutes.step = 1;
  const presets = element('div', undefined, 'schedule-actions');
  for (const value of [61, 90, 120]) {
    const preset = element('button', `${value} דק׳`);
    preset.type = 'button';
    preset.addEventListener('click', () => { if (!minutes.disabled) minutes.value = value; });
    presets.append(preset);
  }
  form.append(presets);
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
      const response = await api(endpoint, 'GET', undefined, scope);
      if (isCurrent(scope)) render(response.seconds);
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
    if (!value && !confirm('לבטל את הכיבוי האוטומטי בשקע? ההגדרה נשמרת בשקע וחלה גם על הדלקות עתידיות.')) return;
    if (value > 0 && value < 61 && !confirm('כיבוי בפועל לאחר פחות מ־61 דקות טרם אומת. לשמור את ההגדרה בשקע?')) return;
    enabled.disabled = minutes.disabled = save.disabled = refresh.disabled = true;
    panelMessage(scope, '');
    try {
      const response = await api(endpoint, 'PATCH', { minutes: value, expected_seconds: seconds });
      render(response.seconds);
      panelMessage(scope, results[response.result], response.result !== 'verified');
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

function savePreferences(id, changes) {
  return api(`devices/${id}/preferences`, 'PATCH', changes);
}

function timer(device) {
  const scope = openPanel('טיימר במכשיר');
  const form = element('form', undefined, 'fields');
  const minutes = field(form, 'משך ההפעלה בדקות', 'number', 30);
  minutes.required = true;
  minutes.min = 1;
  minutes.max = 180;
  const start = element('button', 'הפעלה עם טיימר', 'primary');
  form.append(start);
  form.addEventListener('submit', busyButton(start,
    () => power(device, true, minutes.valueAsNumber, scope)));
  panelBody.append(form);
}

async function schedules(device) {
  const scope = openPanel(`תזמונים · ${device.alias || device.name}`);
  const endpoint = `devices/${device.id}/schedules`;
  const content = element('div');
  panelBody.append(content);
  let draft;
  const renderList = async (focusSlot) => {
    content.replaceChildren(element('p', 'קורא תזמונים מהמכשיר…'));
    try {
      const { items, revision, read_at } = await api(endpoint, 'GET', undefined, scope);
      if (!isCurrent(scope)) return;
      const list = element('ul', undefined, 'schedule-list');
      const form = element('form', undefined, 'fields');
      const details = element('details');
      const title = element('summary', 'תזמון שבועי חדש');
      details.append(title, form);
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
      const inputs = [...select.querySelectorAll('input')];
      const shortcuts = element('div', undefined, 'schedule-actions');
      for (const [label, days] of [['כל השבוע', [0, 1, 2, 3, 4, 5, 6]], ['א׳–ה׳', [6, 0, 1, 2, 3]]]) {
        const choose = element('button', label);
        choose.type = 'button';
        choose.onclick = () => inputs.forEach(input => { input.checked = days.includes(Number(input.value)); });
        shortcuts.append(choose);
      }
      const save = element('button', 'שמירה במכשיר', 'primary');
      const reset = element('button', 'תזמון חדש');
      const editStatus = element('small', 'עריכת שעות וימים באותו חריץ אומתה בסימולציה וממתינה לבדיקת קבלה בשקע.');
      editStatus.hidden = true;
      reset.type = 'button';
      const loadDraft = values => {
        draft = values;
        start.value = values?.start || '';
        end.value = values?.end || '';
        inputs.forEach(input => { input.checked = Boolean(values?.days.includes(Number(input.value))); });
        title.textContent = values?.id ? 'עריכת תזמון באותו חריץ' : 'תזמון שבועי חדש';
        editStatus.hidden = !values?.id;
        if (values) details.open = true;
      };
      reset.onclick = () => loadDraft(null);
      const readDraft = () => ({ id: draft?.id, start: start.value, end: end.value,
        days: inputs.filter(input => input.checked).map(input => Number(input.value)) });
      form.append(times, select, shortcuts, editStatus, save, reset);
      loadDraft(draft);
      form.addEventListener('submit', busyButton(save, async () => {
        const { id, ...values } = readDraft();
        if (!values.days.length || values.start === values.end) throw new Error('בחרו ימים ושעות הפעלה וכיבוי שונות.');
        if (!confirmSchedule(values, items, id)) return;
        const { result } = await api(id ? `${endpoint}/${id}` : endpoint, id ? 'PUT' : 'POST', { ...values, revision });
        if (!isCurrent(scope)) return;
        draft = result === 'verified' ? null : { id, ...values };
        await renderList(id);
        panelMessage(scope, results[result], result !== 'verified');
      }));
      for (const item of items) {
        const row = element('li');
        const label = element('div');
        const time = element('strong', `${item.start} – ${item.end}`);
        time.dir = 'ltr';
        const days = weekdays.filter(([id]) => item.days.includes(id)).map(([, name]) => name).join(' · ');
        label.append(time, element('small', scheduleCaption(item, days)));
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
          if (!item.enabled && item.days.length && !confirmSchedule(item, items, item.id)) return;
          if (details.open) draft = readDraft();
          const { result } = await api(`${endpoint}/${item.id}`, 'PATCH', { revision, enabled: !item.enabled });
          if (!isCurrent(scope)) return;
          await renderList(item.id);
          panelMessage(scope, results[result], result !== 'verified');
        }));
        const remove = element('button', 'מחיקה');
        remove.type = 'button';
        remove.setAttribute('aria-label', `מחיקת התזמון ${item.start} עד ${item.end}`);
        remove.addEventListener('click', busyButton(remove, async () => {
          if (!confirm(`למחוק מהמכשיר את התזמון ${item.start}–${item.end} (${days || 'חד־פעמי'})?`)) return;
          if (details.open) draft = readDraft();
          const { result } = await api(`${endpoint}/${item.id}`, 'DELETE', { revision });
          if (!isCurrent(scope)) return;
          if (draft?.id === item.id && result === 'verified') draft = null;
          await renderList();
          panelMessage(scope, results[result], result !== 'verified');
        }));
        const controls = element('div', undefined, 'schedule-actions');
        if (item.editable && device.auto_shutdown) {
          const edit = element('button', 'עריכה');
          const duplicate = element('button', 'שכפול');
          for (const [button, values] of [[edit, item], [duplicate, { ...item, id: undefined }]]) {
            button.onclick = () => { loadDraft(values); start.focus(); };
            controls.append(button);
          }
        }
        controls.append(toggle, remove);
        row.append(label, controls);
        list.append(row);
      }
      const refresh = element('button', 'רענון תזמונים');
      refresh.addEventListener('click', () => {
        if (details.open) draft = readDraft();
        void renderList();
      });
      content.replaceChildren(element('p', `${items.length} תזמונים · קריאה מ־${dateTime.format(read_at * 1000)}`),
        items.length ? list : element('p', 'אין תזמונים שמורים במכשיר.'), details, refresh);
      if (typeof focusSlot === 'string') $(`[data-slot="${focusSlot}"]`, content)?.focus();
    } catch (error) {
      if (!isCurrent(scope)) return;
      const retry = element('button', 'ניסיון נוסף');
      retry.addEventListener('click', renderList);
      content.replaceChildren(element('p', error.message), retry);
    }
  };
  await renderList();
}

function scheduleCaption(item, days) {
  if (!item.days.length) {
    const ends = new Date(item.end_at);
    return `חד־פעמי · ${dateTime.format(new Date(item.start_at))} עד ${dateTime.format(ends)}${ends < Date.now() ? ' · חלף' : ''}`;
  }
  return days + (item.end < item.start ? ' · כיבוי ביום הבא' : '');
}

function confirmSchedule(values, items, id) {
  const toMinutes = time => time.split(':').map(Number).reduce((hours, minutes) => hours * 60 + minutes);
  const windows = item => item.days.map(day => {
    const start = toMinutes(item.start);
    const end = toMinutes(item.end);
    return [day * 1440 + start, day * 1440 + end + (end < start ? 1440 : 0)];
  });
  const overlaps = items.some(item => item.id !== id && item.enabled && windows(item).some(([from, to]) =>
    windows(values).some(([start, end]) => [-10080, 0, 10080].some(week => start + week < to && end + week > from))));
  const selectedDays = weekdays.filter(([day]) => values.days.includes(day)).map(([, name]) => name).join(' · ');
  const summary = `לשמור הפעלה ב־${values.start} וכיבוי ב־${values.end}${values.end < values.start ? ' ביום הבא' : ''} בימים ${selectedDays}?`;
  return confirm(summary + (overlaps ? '\nחלון הפעולה חופף לתזמון שבועי פעיל אחר באותו מכשיר.' : ''));
}

function addCard(id) {
  const card = $('#card').content.firstElementChild.cloneNode(true);
  const current = () => state.devices.find(device => device.id === id);
  $('.power', card).addEventListener('click', () => power(current(), current().state !== 'on'));
  $('.timer', card).addEventListener('click', () => timer(current()));
  $('.schedules', card).addEventListener('click', () => schedules(current()));
  $('.edit', card).addEventListener('click', () => edit(current()));
  $('.quick-auto', card).addEventListener('click', () => autoShutdown(current()));
  $('.refresh-state', card).addEventListener('click', () => refreshDevice(current()));
  $('.favorite', card).addEventListener('click', async () => {
    const device = current();
    try {
      await savePreferences(id, { favorite: !device.favorite });
    } catch (error) {
      message(note, error.message, true);
    }
  });
  cards.set(id, card);
  return card;
}

function render() {
  const term = $('#search').value.trim().toLocaleLowerCase('he-IL');
  const visible = state.devices.filter(device => (!term ||
    [device.alias, device.name, device.room].some(text => text.toLocaleLowerCase('he-IL').includes(term))) &&
    (filter === 'all' ||
    (filter === 'on' && connected && device.online && device.state === 'on') ||
    (filter === 'favorite' && device.favorite)));
  const live = connected ? state.devices.filter(device => device.online) : [];
  const measured = live.filter(device => typeof device.watts === 'number');
  $('#total').textContent = connected ? state.devices.length : '—';
  $('#active').textContent = connected ? live.filter(device => device.state === 'on').length : '—';
  $('#offline').textContent = connected ? state.devices.length - live.length : '—';
  $('#alerts').textContent = state.alerts.length ? `התראות (${state.alerts.length})` : 'התראות';
  $('#storage-status').hidden = !state.storage_error;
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
    const freshness = $('.freshness', card);
    freshness.textContent = !online || device.reading_age === null ? '' :
      `${device.source === 'tcp' ? 'קריאת TCP' : device.source === 'udp' ? 'עדכון מהמכשיר' : 'ממתין לקריאה'} · ${device.reading_age === 0 ? 'עכשיו' : 'לפני ' + device.reading_age + ' שנ׳'}`;
    if (online && device.tcp === false) freshness.textContent += ' · קריאת TCP נכשלה';
    const quick = $('.quick-auto', card);
    quick.hidden = !device.auto_shutdown;
    quick.disabled = !online || busy;
    quick.textContent = !online || device.auto_seconds === null ? 'כיבוי אוטומטי' :
      device.auto_seconds === 0 ? 'כיבוי אוטומטי · ללא הגבלה' : `כיבוי אוטומטי · ${Math.ceil(device.auto_seconds / 60)} דק׳`;
    const summary = device.schedule_summary;
    $('.next-schedule', card).textContent = summary ? (summary.stale || !connected ? 'נתוני התזמונים דורשים רענון' :
      summary.next ? `${summary.active} תזמונים פעילים · הבא ${weekTime.format(summary.next.at * 1000)} · ${actionLabels[summary.next.action]}` :
        `${summary.active} תזמונים פעילים`) : '';
    $('.device-alert', card).hidden = !state.alerts.some(alert => alert.device_id === device.id);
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
    $('.refresh-state', card).hidden = !device.power;
    $('.refresh-state', card).disabled = !online || busy;
    const favorite = $('.favorite', card);
    favorite.disabled = !connected;
    favorite.setAttribute('aria-pressed', String(Boolean(device.favorite)));
    favorite.textContent = device.favorite ? '★' : '☆';
  }
}

async function refreshDevice(device, scope) {
  const report = (text, error) => scope ? panelMessage(scope, text, error) : message(note, text, error);
  try {
    const { state } = await api(`devices/${device.id}/state`, 'GET', undefined, scope);
    report(`מצב שנקרא מהמכשיר · ${state === 'on' ? 'פעיל' : 'כבוי'}`);
  } catch (error) {
    report(error.message, true);
  }
}

$('#search').addEventListener('input', render);
for (const button of document.querySelectorAll('[data-filter]')) {
  button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    localStorage.setItem('switcher-filter', filter);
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

function downloadJson(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = element('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('#alerts').addEventListener('click', () => {
  const scope = openPanel('התראות פתוחות');
  const list = element('ul', undefined, 'schedule-list');
  const refreshList = () => {
    list.replaceChildren(...state.alerts.map(item => {
      const row = element('li');
      const label = element('div', `${item.name} · ${actionLabels[item.action] || item.action}`);
      label.append(element('small', `${dateTime.format(item.at * 1000)} · ${item.result === 'failed' ? 'השליחה נכשלה' : 'תוצאה לא אומתה'}`));
      const actions = element('div', undefined, 'schedule-actions');
      if (item.action === 'off' || item.action === 'on' || item.action === 'timer') {
        const read = element('button', 'בדוק מצב');
        read.onclick = busyButton(read, () => refreshDevice({ id: item.device_id }, scope));
        actions.append(read);
      }
      const acknowledge = element('button', 'סגירה לאחר בדיקה');
      acknowledge.onclick = busyButton(acknowledge, async () => {
        if (!confirm('לסגור את ההתראה לאחר שבדקתם את המכשיר?')) return;
        await api(`alerts/${item.id}`, 'PATCH', {});
        state.alerts = state.alerts.filter(alert => alert.id !== item.id);
        if (isCurrent(scope)) refreshList();
      });
      actions.append(acknowledge);
      row.append(label, actions);
      return row;
    }));
    if (!state.alerts.length) list.append(element('li', 'אין התראות פתוחות.'));
  };
  refreshList();
  panelBody.append(list);
});

$('#history').addEventListener('click', async () => {
  const scope = openPanel('יומן פעולות');
  try {
    const events = await api('history', 'GET', undefined, scope);
    if (!isCurrent(scope)) return;
    const list = element('ul', undefined, 'history-list');
    const search = element('input');
    search.type = 'search';
    search.placeholder = 'סינון לפי מכשיר או פעולה';
    search.setAttribute('aria-label', search.placeholder);
    const resultFilter = element('select');
    resultFilter.setAttribute('aria-label', 'סינון לפי תוצאה');
    const labels = { verified: 'אומת', unverified: 'לא אומת', failed: 'השליחה נכשלה', pending: 'בתהליך' };
    for (const [value, text] of [['', 'כל התוצאות'], ...Object.entries(labels)]) {
      const option = element('option', text);
      option.value = value;
      resultFilter.append(option);
    }
    const renderHistory = () => {
      const term = search.value.trim().toLowerCase();
      const filtered = events.filter(item => (!resultFilter.value || item.result === resultFilter.value)
        && [item.name, actionLabels[item.action] || item.action].some(text => text.toLowerCase().includes(term)));
      list.replaceChildren(...filtered.map(item => {
        const row = element('li', [dateTime.format(item.at * 1000), item.name, actionLabels[item.action],
          labels[item.result]].filter(Boolean).join(' · '));
        row.append(element('small', `#${item.id}${item.finished ? ' · הסתיים ' + dateTime.format(item.finished * 1000) : ''}`));
        return row;
      }));
      if (!filtered.length) list.append(element('li', 'אין פעולות בתצוגה זו.'));
    };
    search.oninput = resultFilter.onchange = renderHistory;
    const download = element('button', 'ייצוא יומן');
    download.onclick = () => downloadJson(events, 'switcher-history.json');
    panelBody.append(search, resultFilter, download, list);
    renderHistory();
  } catch (error) {
    panelMessage(scope, error.message, true);
  }
});

$('#diagnostics').addEventListener('click', async () => {
  const scope = openPanel('אבחון חיבור');
  try {
    const detail = await api('diagnostics', 'GET', undefined, scope);
    if (!isCurrent(scope)) return;
    panelBody.append(element('p', `Switcher ${detail.version} · aioswitcher ${detail.aioswitcher}`),
      element('p', `גילוי: ${detail.ready ? 'מאזין' : 'ממתין'} · ניסיונות התאוששות: ${detail.discovery_restarts}`),
      element('p', `אחסון: ${detail.storage_error ? 'נרשמה תקלה' : 'פעיל'} · התראות: ${detail.alerts}`));
    const list = element('ul', undefined, 'history-list');
    for (const device of detail.devices) {
      list.append(element('li', `${device.model} · ${device.online ? 'זוהה' : 'לא זמין'} · TCP: ${device.tcp === null ? 'טרם נבדק' : device.tcp ? 'תקין' : 'נכשל'}${device.auth_required ? ' · נדרש מפתח' : ''}`));
    }
    panelBody.append(list, element('p', 'אם מכשיר אינו מתגלה, בדקו שהוא באותה רשת מקומית ושהרשת וחומת האש מאפשרות שידורי UDP.'));
    const download = element('button', 'הורדת דוח');
    download.onclick = () => downloadJson(detail, 'switcher-diagnostics.json');
    panelBody.append(download);
  } catch (error) {
    panelMessage(scope, error.message, true);
  }
});

$('#calendar').addEventListener('click', async () => {
  const scope = openPanel('לוח תזמונים');
  const holder = element('div');
  const controls = element('div', undefined, 'toolbar');
  const deviceFilter = element('select');
  const view = element('select');
  deviceFilter.setAttribute('aria-label', 'בחירת מכשיר');
  view.setAttribute('aria-label', 'תצוגת תזמונים');
  const option = (select, title, value) => {
    const item = element('option', title);
    item.value = value;
    select.append(item);
  };
  option(deviceFilter, 'כל המכשירים', '');
  option(view, 'רשימה', 'list');
  option(view, 'לוח שבועי', 'week');
  const devices = state.devices.filter(device => device.schedules);
  devices.forEach(device => option(deviceFilter, device.alias || device.name, device.id));
  const enabled = element('input');
  enabled.type = 'checkbox';
  const activeLabel = element('label', undefined, 'check');
  activeLabel.append(enabled, 'פעילים בלבד');
  const reload = element('button', 'רענון מהמכשירים');
  controls.append(deviceFilter, view, activeLabel, reload);
  panelBody.append(controls, holder);
  let groups = [];
  const draw = () => {
    const selected = groups.filter(row => !deviceFilter.value || row.device.id === deviceFilter.value);
    const filtered = group => (group.items || []).filter(item => !enabled.checked || item.enabled);
    const buttonFor = (group, item) => {
      const button = element('button', `${item.start}–${item.end} · ${group.device.alias || group.device.name}`, 'calendar-entry');
      button.dataset.inactive = String(!item.enabled);
      button.disabled = !state.devices.find(row => row.id === group.device.id)?.online;
      button.onclick = () => schedules(group.device);
      return button;
    };
    holder.replaceChildren();
    if (view.value === 'week') {
      const week = element('div', undefined, 'week');
      for (const [day, name] of weekdays) {
        const column = element('section', undefined, 'week-day');
        column.append(element('strong', name));
        const rows = selected.flatMap(group => filtered(group).filter(item => item.days.includes(day))
          .map(item => ({ group, item })));
        rows.sort((a, b) => a.item.start.localeCompare(b.item.start));
        for (const { group, item } of rows) column.append(buttonFor(group, item));
        week.append(column);
      }
      holder.append(week, element('small', 'תזמונים חד־פעמיים מוצגים ברשימה.'));
    }
    for (const group of selected) {
      holder.append(element('h3', group.device.alias || group.device.name));
      if (group.error) { holder.append(element('p', group.error)); continue; }
      const age = Date.now() - group.read_at * 1000;
      holder.append(element('small', `קריאה מהמכשיר · ${dateTime.format(group.read_at * 1000)}${age > 180000 ? ' · דורשת רענון' : ''}`));
      if (view.value !== 'list') continue;
      const list = element('ul', undefined, 'schedule-list');
      for (const item of filtered(group)) {
        const row = element('li');
        const days = weekdays.filter(([id]) => item.days.includes(id)).map(([, name]) => name).join(' · ');
        row.append(buttonFor(group, item), element('small', scheduleCaption(item, days)));
        list.append(row);
      }
      if (!list.children.length) list.append(element('li', 'אין תזמונים בתצוגה זו.'));
      holder.append(list);
    }
    if (!selected.length) holder.append(element('p', 'אין מכשירים זמינים להצגה.'));
  };
  async function load(cached) {
    reload.disabled = true;
    holder.replaceChildren(element('p', 'טוען תזמונים…'));
    try {
      groups = [];
      for (const device of devices) {
        if (!isCurrent(scope)) return;
        try {
          groups.push({ device, ...await api(`devices/${device.id}/schedules?cached=${cached}`, 'GET', undefined, scope) });
        } catch (error) {
          groups.push({ device, error: error.message });
        }
      }
      if (isCurrent(scope)) draw();
    } finally {
      reload.disabled = false;
    }
  }
  deviceFilter.onchange = view.onchange = enabled.onchange = draw;
  reload.onclick = () => load(false);
  await load(true);
});

$('#backup').addEventListener('click', () => {
  const scope = openPanel('גיבוי ושחזור');
  const save = element('button', 'הורדת גיבוי');
  save.onclick = busyButton(save, async () => {
    const data = await api('backup', 'GET', undefined, scope);
    if (isCurrent(scope)) downloadJson({ ...data, display: { filter, theme: document.documentElement.dataset.theme } }, 'switcher-backup.json');
  });
  const file = element('input');
  file.type = 'file';
  file.accept = 'application/json,.json';
  const label = element('label', 'בחירת קובץ גיבוי');
  label.append(file);
  const restore = element('button', 'שחזור העדפות');
  restore.onclick = busyButton(restore, async () => {
    const selected = file.files[0];
    if (!selected || selected.size > 32000) throw new Error('בחרו קובץ גיבוי JSON תקין.');
    const { version, devices, display } = JSON.parse(await selected.text());
    if (!isCurrent(scope) || !confirm('לשחזר שמות, חדרים ומועדפים למכשירים מוכרים והעדפות תצוגה?')) return;
    const { restored } = await api('backup', 'PUT', { version, devices });
    if (isCurrent(scope) && ['light', 'dark'].includes(display?.theme)) {
      localStorage.setItem('switcher-theme', display.theme);
      setTheme(display.theme);
    }
    if (isCurrent(scope) && ['all', 'on', 'favorite'].includes(display?.filter)) {
      $(`[data-filter="${display.filter}"]`).click();
    }
    panelMessage(scope, `ההעדפות שוחזרו עבור ${restored} מכשירים מוכרים.`);
  });
  panelBody.append(element('p', 'גיבוי שמות, חדרים, מועדפים ותצוגה. תזמונים והגדרות בשקעים נשמרים במכשירים.'),
    save, label, restore);
});

let lastSummary = 0;
function checkSummary() {
  if (document.hidden || !connected || Date.now() - lastSummary < 30000) return;
  if (state.devices.some(device => device.online && !device.busy &&
    ((device.auto_shutdown && device.auto_seconds === null) ||
      (device.schedules && (!device.schedule_summary || device.schedule_summary.stale))))) {
    lastSummary = Date.now();
    void api('summary').catch(() => {});
  }
}
document.addEventListener('visibilitychange', checkSummary);

const events = new EventSource(mount + '/api/events');
events.onmessage = event => {
  connected = true;
  state = JSON.parse(event.data);
  render();
  checkSummary();
};
events.onerror = () => {
  connected = false;
  render();
};
