export const page = '<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>HomeHub</title>' +
  '<meta name="color-scheme" content="light dark"><link rel="icon" href="/favicon.svg" type="image/svg+xml">' +
  '<link rel="stylesheet" href="/portal.css"><script src="/portal.js" type="module"></script></head>' +
  '<body><main><header><h1>HomeHub</h1><button id="logout" hidden>יציאה</button></header>' +
  '<p id="notice" role="status">בודק את החיבור…</p><form id="login" hidden><label for="account">חשבון</label><input id="account" name="account" required maxlength="32" autocomplete="username">' +
  '<label for="key">מפתח גישה</label><input id="key" name="key" required type="password" maxlength="43" autocomplete="current-password">' +
  '<button>כניסה</button></form><ul id="apps" aria-label="אפליקציות"></ul></main></body></html>';

export const style = 'html{color-scheme:light dark;font:17px system-ui;background:Canvas;color:CanvasText}' +
  'body{margin:0}main{max-width:42rem;margin:3rem auto;padding:0 1.2rem}' +
  'header{display:flex;justify-content:space-between;align-items:center;border-block-end:1px solid GrayText;margin-bottom:1.3rem}' +
  'form{max-width:20rem;display:grid;gap:.65rem}button,input{font:inherit;padding:.6rem;border:1px solid GrayText;border-radius:.35rem}' +
  'button{cursor:pointer}ul{list-style:none;padding:0;display:grid;gap:.65rem}li a,li span{display:block;padding:.8rem;border:1px solid GrayText;border-radius:.35rem}' +
  'li a{color:LinkText}p{min-height:1.35em}[hidden]{display:none!important}';

export const script = `
const login = document.querySelector('#login');
const logout = document.querySelector('#logout');
const notice = document.querySelector('#notice');
const apps = document.querySelector('#apps');
const labels = {
  ready: 'זמין', degraded: 'תקינות חלקית', stopped: 'עצור', missing: 'טרם הותקן',
  maintenance: 'בתחזוקה', starting: 'בהפעלה', retrying: 'ממתין לניסיון חוזר',
};

async function status() {
  const response = await fetch('/api/v1/status');
  if (response.status === 401) {
    notice.textContent = '';
    login.hidden = false;
    logout.hidden = true;
    apps.replaceChildren();
    return;
  }
  if (!response.ok) throw new Error('Status unavailable');
  const state = await response.json();
  login.hidden = true;
  logout.hidden = false;
  notice.textContent = state.role === 'view' ? 'הרשאת צפייה' : 'הרשאת שליטה';
  apps.replaceChildren(...state.apps.map(app => {
    const item = document.createElement('li');
    const link = document.createElement(app.available ? 'a' : 'span');
    if (app.available) link.href = app.url;
    const label = !app.available && app.status === 'ready' ? 'נדרש עדכון רכיב' : labels[app.status] || 'לא זמין';
    link.textContent = app.label + ' · ' + label;
    item.append(link);
    return item;
  }));
}

async function action(path, body) {
  return fetch(path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-HomeHub-LAN': 'portal' } });
}

login.addEventListener('submit', async event => {
  event.preventDefault();
  const values = new FormData(login);
  const button = login.querySelector('button');
  button.disabled = true;
  try {
    const response = await action('/session', { name: values.get('account'), key: values.get('key') });
    if (!response.ok) {
      notice.textContent = response.status === 429 ? 'המתינו לפני ניסיון נוסף.' : 'הכניסה נכשלה.';
      return;
    }
    await status();
  } catch {
    notice.textContent = 'החיבור לשרת אינו זמין.';
  } finally {
    login.elements.key.value = '';
    button.disabled = false;
  }
});

logout.addEventListener('click', async () => {
  try {
    if (!(await action('/logout', {})).ok) throw new Error('Logout failed');
    notice.textContent = '';
    await status();
  } catch {
    notice.textContent = 'היציאה נכשלה.';
  }
});
status().catch(() => {
  login.hidden = false;
  notice.textContent = 'החיבור לשרת אינו זמין.';
});
`;
