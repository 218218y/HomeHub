import { rememberedDays } from './gateway-access.mjs';

export const page = '<!doctype html><html lang="he" dir="rtl" data-presentation="portal"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>מרכז הבית</title>' +
  '<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#111417"><link rel="icon" href="/homehub-192.png" type="image/png" sizes="192x192"><link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any"><link rel="manifest" href="/homehub.webmanifest">' +
  '<link rel="stylesheet" href="/assets/presentation.css"><script src="/portal-presentation.js" blocking="render"></script>' +
  '<link rel="stylesheet" href="/assets/base.css"><link rel="stylesheet" href="/assets/style.css"><link rel="stylesheet" href="/portal.css"><script src="/portal.js" type="module"></script></head>' +
  '<body class="home-page"><main class="home-main"><header class="home-heading"><h1>מרכז הבית</h1><div class="home-tools"><button id="theme" type="button" class="icon-button theme-toggle" aria-label="החלפת ערכת נושא">◐</button><button id="logout" class="button" hidden>יציאה</button></div></header>' +
  '<p id="notice" role="status">בודק את החיבור…</p><form id="login" hidden><label for="account">חשבון</label><input id="account" name="account" required maxlength="32" autocomplete="username">' +
  '<label for="key">מפתח גישה</label><input id="key" name="key" required type="password" maxlength="43" autocomplete="current-password">' +
  '<label class="remember-device"><input type="checkbox" name="remember" checked> זכור אותי במחשב זה ל־' + rememberedDays + ' ימים</label><button class="button">כניסה</button></form><div id="apps" class="apps" aria-label="אפליקציות" hidden></div><section id="home-shortcuts" aria-label="שליטה מהירה במכשירים" hidden></section></main></body></html>';

export const style = '#login{width:min(100%,24rem);display:grid;gap:.65rem;padding:1.2rem;background:var(--surface);border:1px solid var(--edge);border-radius:16px;margin-inline:auto}' +
  '#login input{font:inherit;color:var(--text);background:var(--raised);padding:.7rem;border:1px solid var(--edge);border-radius:.6rem;min-width:0}' +
  '#login .remember-device{display:flex;align-items:center;gap:.5rem;font-size:.9rem}#login .remember-device input{width:1rem;height:1rem;padding:0}' +
  '#notice{margin:0;min-block-size:0;text-align:center}#notice:empty{display:none}.app-card[aria-disabled=true]{opacity:.65;cursor:default}' +
  ':focus-visible{outline:2px solid var(--accent);outline-offset:3px}[hidden]{display:none!important}';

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
const shortcuts = document.querySelector('#home-shortcuts');
let dashboard;
let checking = false;
let authenticated = false;
let generation = 0;
function hideDashboard() {
  authenticated = false;
  apps.hidden = shortcuts.hidden = true;
  dashboard?.renderDashboard(null);
}
function showLogin() {
  hideDashboard();
  notice.textContent = '';
  login.hidden = false;
  logout.hidden = true;
}

async function status() {
  const version = generation;
  const response = await fetch('/api/v1/status', { cache: 'no-store' });
  if (version !== generation) return;
  if (response.status === 401) { showLogin(); return; }
  if (!response.ok) throw new Error('Status unavailable');
  const state = await response.json();
  if (!Array.isArray(state.apps)) throw new Error('Invalid status');
  // Do not load the authenticated dashboard until the gateway authorizes the session.
  dashboard ??= await import('/assets/gateway-home.js');
  if (version !== generation) return;
  dashboard.renderDashboard(state.apps);
  authenticated = true;
  login.hidden = true;
  logout.hidden = false;
  apps.hidden = shortcuts.hidden = false;
  notice.textContent = state.apps.length ? '' : 'אין אפליקציות זמינות לחשבון זה.';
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
  generation++;
  try {
    const response = await action('/session', { name: values.get('account'), key: values.get('key'), remember: values.has('remember') });
    if (!response.ok) {
      notice.textContent = response.status === 429 ? 'המתינו לפני ניסיון נוסף.' : response.status === 503 ? 'לא ניתן לשמור את ההתחברות במחשב. בדקו את שירות HomeHub.' : 'הכניסה נכשלה.';
      return;
    }
    await status();
  } catch {
    notice.textContent = 'החיבור לשרת או טעינת דף הבית נכשלו. בדקו שהותקנה הגרסה המעודכנת.';
  } finally {
    login.elements.key.value = '';
    button.disabled = false;
  }
});

logout.addEventListener('click', async () => {
  generation++;
  logout.disabled = true;
  try {
    if (!(await action('/logout', {})).ok) throw new Error('Logout failed');
    notice.textContent = '';
    await status();
  } catch {
    notice.textContent = 'היציאה נכשלה.';
  } finally { logout.disabled = false; }
});
function initialStatus() { return status().then(() => {
  if (cloudOrigin && window.parent !== window) window.parent.postMessage({ type: 'homehub:gateway-ready', version: 1 }, cloudOrigin);
}).catch(() => {
  hideDashboard();
  login.hidden = false;
  notice.textContent = 'החיבור לשרת או טעינת דף הבית נכשלו. בדקו שהותקנה הגרסה המעודכנת.';
  if (cloudOrigin && window.parent !== window) window.parent.postMessage({ type: 'homehub:gateway-ready', version: 1 }, cloudOrigin);
}); }

window.addEventListener('pagehide', () => {
  login.elements.key.value = '';
  generation++;
  hideDashboard();
  logout.hidden = true;
});
window.addEventListener('pageshow', event => { if (event.persisted) void initialStatus(); });
// A revoked or expired session must remove the dashboard and its device frames.
setInterval(async () => {
  if (!authenticated || checking || logout.disabled || document.hidden) return;
  checking = true;
  try { await status(); }
  catch { notice.textContent = 'לא ניתן לרענן את מצב המכשירים.'; }
  finally { checking = false; }
}, 5000);
void initialStatus();
`;
