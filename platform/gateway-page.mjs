export const page = '<!doctype html><html lang="he" dir="rtl" data-presentation="portal"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>HomeHub</title>' +
  '<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#111417"><link rel="icon" href="/homehub-192.png" type="image/png" sizes="192x192"><link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any"><link rel="manifest" href="/homehub.webmanifest">' +
  '<link rel="stylesheet" href="/portal.css"><script src="/portal-presentation.js" blocking="render"></script><script src="/portal.js" type="module"></script></head>' +
  '<body><main><header><h1><img src="/favicon.svg" width="40" height="40" alt="">HomeHub</h1><div class="portal-actions"><button id="theme" type="button" aria-label="החלפת ערכת נושא">◐</button><button id="logout" hidden>יציאה</button></div></header>' +
  '<p id="notice" role="status">בודק את החיבור…</p><form id="login" hidden><label for="account">חשבון</label><input id="account" name="account" required maxlength="32" autocomplete="username">' +
  '<label for="key">מפתח גישה</label><input id="key" name="key" required type="password" maxlength="43" autocomplete="current-password">' +
  '<button>כניסה</button></form><ul id="apps" aria-label="אפליקציות"></ul></main></body></html>';

export const style = 'html{color-scheme:light dark;font:17px system-ui;scrollbar-gutter:stable;' +
  '--page:light-dark(#f5f3ee,#111417);--surface:light-dark(#fffdf9,#181c20);--edge:light-dark(#d6d0c6,#45505a);' +
  '--prepaint-light:#f5f3ee;--prepaint-dark:#111417;--accent:light-dark(#895021,#e5be8b);background:var(--page);color:CanvasText}' +
  'html[data-theme=light]{color-scheme:light}html[data-theme=dark]{color-scheme:dark}.portal-actions{display:flex;gap:.5rem}body{margin:0}main{max-width:42rem;margin:clamp(1.2rem,5vw,3rem) auto;padding:0 1.2rem}' +
  'header{display:flex;justify-content:space-between;align-items:center;border-block-end:1px solid var(--edge);margin-bottom:1.3rem}' +
  'h1{display:flex;align-items:center;gap:.55rem}form{max-width:20rem;display:grid;gap:.65rem}' +
  'button,input{font:inherit;color:inherit;background:var(--surface);padding:.6rem;border:1px solid var(--edge);border-radius:.5rem}' +
  'button{cursor:pointer}ul{list-style:none;padding:0;display:grid;gap:.65rem}' +
  'li a,li span{display:block;padding:.8rem;border:1px solid var(--edge);border-radius:.6rem;background:var(--surface)}' +
  'li a{color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}' +
  'p{min-block-size:2lh}[hidden]{display:none!important}';

export const script = `
const cloudOrigin = document.querySelector('meta[name="homehub-cloud-origin"]')?.content;
const presentation = window.homeHubPresentation;
const theme = document.querySelector('#theme');
function renderTheme() {
  const light = presentation.resolvedTheme === 'light';
  theme.textContent = light ? '☾' : '☀';
  theme.title = light ? 'מעבר למצב כהה' : 'מעבר למצב בהיר';
  theme.setAttribute('aria-label', theme.title);
}
if (presentation) {
  theme.addEventListener('click', () => presentation.set(presentation.resolvedTheme === 'light' ? 'dark' : 'light'));
  presentation.subscribe(renderTheme);
  renderTheme();
}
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
  notice.textContent = !state.apps.length ? 'אין אפליקציות זמינות לחשבון זה.' :
    state.role === 'view' ? 'הרשאת צפייה' : 'הרשאת שליטה';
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
function initialStatus() { return status().then(() => {
  if (cloudOrigin && window.parent !== window) window.parent.postMessage({ type: 'homehub:gateway-ready', version: 1 }, cloudOrigin);
}).catch(() => {
  login.hidden = true;
  notice.textContent = 'החיבור לשרת אינו זמין.';
}); }

window.addEventListener('pagehide', () => {
  login.elements.key.value = '';
  apps.replaceChildren();
  logout.hidden = true;
});
window.addEventListener('pageshow', event => { if (event.persisted) void initialStatus(); });
void initialStatus();
`;
