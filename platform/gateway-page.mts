import { homeSettings } from './home-settings.mts';

const page =
  '<!doctype html><html lang="he" dir="rtl" data-presentation="portal"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>מרכז הבית</title>' +
  '<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#111417"><link rel="icon" href="/homehub-192.png" type="image/png" sizes="192x192"><link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any"><link rel="manifest" href="/homehub.webmanifest">' +
  '<link rel="preload" href="/assets/heebo-hebrew.woff2" as="font" type="font/woff2" crossorigin>' +
  '<link rel="preload" href="/assets/heebo-latin.woff2" as="font" type="font/woff2" crossorigin>' +
  '<link rel="stylesheet" href="/assets/presentation.css"><script src="/portal-presentation.js" blocking="render"></script>' +
  '<link rel="stylesheet" href="/assets/base.css"><link rel="stylesheet" href="/assets/style.css"><link rel="stylesheet" href="/portal.css"><script src="/portal.js" type="module"></script></head>' +
  '<body class="home-page"><main class="home-main"><header class="home-heading"><h1>מרכז הבית</h1><div class="home-tools"><a id="manage" class="icon-button" href="/manage/" aria-label="ניהול מערכת" title="ניהול מערכת" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#settings"></use></svg></a><button id="remote-desktop" type="button" class="icon-button" aria-label="שליטה מרחוק במחשב הבית" title="שליטה מרחוק במחשב הבית" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#monitor"></use></svg></button><button id="theme" type="button" class="icon-button theme-toggle" aria-label="החלפת ערכת נושא">◐</button><button id="logout" class="button" hidden>יציאה</button></div></header>' +
  '<div id="remote-desktop-help" role="status" hidden><p id="remote-desktop-text"></p><button id="remote-desktop-file" type="button" class="button">הורדת קובץ חיבור</button></div>' +
  '<p id="gateway-route" hidden></p><p id="notice" role="status">בודק את החיבור…</p><form id="login" hidden><label for="account">חשבון</label><input id="account" name="account" required maxlength="32" autocomplete="username">' +
  '<label for="key">מפתח גישה</label><input id="key" name="key" required type="password" maxlength="43" autocomplete="current-password">' +
  '<label class="remember-device"><input type="checkbox" name="remember" checked> זכור אותי במכשיר הזה</label><button class="button">כניסה</button></form><div id="login-help" hidden><!-- login-help --></div><div id="apps" class="apps" aria-label="אפליקציות" hidden></div><section id="home-shortcuts" aria-label="שליטה מהירה במכשירים" hidden></section></main></body></html>';

// Every computer has its own accounts. The page explains whose key it asks for and how that computer makes another.
const loginHelp = (computer: string) =>
  '<p>לכל מחשב יש מפתח גישה משלו, גם כששם החשבון זהה. כאן נדרש המפתח של ' +
  computer +
  '.</p><p>אם המפתח אינו ידוע, יוצרים חדש ב־PowerShell של ' +
  computer +
  ':</p><code dir="ltr">&amp; "$env:LOCALAPPDATA\\Programs\\HomeHub\\Manage.cmd" lan-account set household control all</code>' +
  '<p>המפתח מופיע פעם אחת, בשורה <bdi>accessKey</bdi>. הוא מחליף את הקודם, וכל מכשיר שנכנס ל' +
  computer +
  ' בחשבון הזה יצטרך להיכנס שוב.</p>';
const scopes: Record<string, string> = { lan: 'lan', 'this-pc': 'this-pc', tailnet: 'tailnet' };
/** of the listener that serves the page */
export function portalPage(cloudOrigin: string | undefined, releaseId: string | undefined, scope?: string | undefined) {
  let body = page;
  if (/^[a-f0-9]{64}$/.test(releaseId ?? '')) {
    const base = '/ui/' + releaseId + '/';
    body = body.replaceAll('/assets/heebo-', base + 'heebo-');
    for (const name of ['presentation', 'base', 'style']) {
      body = body.replace('/assets/' + name + '.css', base + 'gateway-' + name + '.css');
    }
    body = body.replace('</head>', '<meta name="homehub-dashboard" content="' + base + '"></head>');
  }
  if (cloudOrigin)
    body = body.replace('</head>', '<meta name="homehub-cloud-origin" content="' + cloudOrigin + '"></head>');
  body = body.replace('<!-- login-help -->', loginHelp(scope === 'this-pc' ? 'מחשב זה' : 'מחשב הבית'));
  body = body.replace(
    '</head>',
    '<meta name="homehub-gateway-scope" content="' + (scopes[scope ?? 'lan'] ?? 'lan') + '"></head>',
  );
  return body.replace(
    '</head>',
    '<meta name="homehub-home-computer" content="' + homeSettings.homeComputer + '"></head>',
  );
}

export const style =
  '#login{width:min(100%,24rem);display:grid;gap:.65rem;padding:1.2rem;background:var(--surface);border:1px solid var(--edge);border-radius:16px;margin-inline:auto}' +
  '#login input{font:inherit;color:var(--text);background:var(--raised);padding:.7rem;border:1px solid var(--edge);border-radius:.6rem;min-width:0}' +
  '#login .remember-device{display:flex;align-items:center;gap:.5rem;font-size:.9rem}#login .remember-device input{width:1rem;height:1rem;padding:0}' +
  '#login-help{width:min(100%,24rem);margin-inline:auto;font-size:.9rem;color:var(--muted)}#login-help p{margin:0 0 .5rem}#login-help code{display:block;margin-block-end:.5rem;padding:.6rem;background:var(--raised);color:var(--text);border-radius:.6rem;overflow-wrap:anywhere;text-align:left;user-select:all}' +
  '#remote-desktop-help{width:min(100%,36rem);margin-inline:auto;text-align:center;font-size:.9rem;color:var(--muted)}#remote-desktop-text{margin:0 0 .5rem}' +
  '#gateway-route{margin:0;text-align:center;font-size:.85rem;color:var(--muted)}#notice{margin:0;min-block-size:0;text-align:center}#notice:empty{display:none}.app-card[aria-disabled=true]{opacity:.65;cursor:default}' +
  ':focus-visible{outline:2px solid var(--accent);outline-offset:3px}[hidden]{display:none!important}';

export const script = `
import { readJson } from '/portal-json.js';
import { createPortalSession, decodePortalStatus, waitForPortalTask } from '/portal-session.js';
import { createRemoteDesktop } from '/remote-desktop.js';
const cloudOrigin = document.querySelector('meta[name="homehub-cloud-origin"]')?.content;
const dashboardBase = document.querySelector('meta[name="homehub-dashboard"]')?.content;
const scope = document.querySelector('meta[name="homehub-gateway-scope"]')?.content;
// The cloud site shows which way it is connected; a tab opened directly shows it here.
const route = document.querySelector('#gateway-route');
if (window.parent === window) {
  route.textContent = 'מחובר דרך: ' + (scope === 'tailnet' ? 'Tailscale' : scope === 'this-pc' ? 'מחשב זה' : 'הרשת הביתית');
  route.hidden = false;
}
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
const loginHelp = document.querySelector('#login-help');
const manage = document.querySelector('#manage');
const homeComputer = document.querySelector('meta[name="homehub-home-computer"]')?.content;
const remoteDesktop = createRemoteDesktop({ window, document, computer: homeComputer, cloudOrigin });
const logout = document.querySelector('#logout');
const notice = document.querySelector('#notice');
const apps = document.querySelector('#apps');
const shortcuts = document.querySelector('#home-shortcuts');
let dashboard, dashboardLoadFailed = false;
const session = createPortalSession({
  async read(signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const response = await fetch('/api/v1/status', { cache: 'no-store', signal: deadline });
    if (!response.ok) void response.body?.cancel().catch(() => {});
    if (response.status === 401) { dashboardLoadFailed = false; return null; }
    if (!response.ok) throw new Error('Status unavailable');
    const state = decodePortalStatus(await readJson(response, deadline, 64 * 1024));
    deadline.throwIfAborted();
    // Import only after the server has authorized the session. The controller
    // also fences the result if logout or pagehide occurs during this import.
    try {
      dashboard ??= await waitForPortalTask(dashboardBase
        ? import(dashboardBase + 'gateway-home.js') : import('/assets/gateway-home.js'), deadline);
      dashboardLoadFailed = false;
    } catch (error) {
      // Retired or unavailable release: never mix assets from another release
      // or automatically reload a document. A manual reload obtains a new ID.
      if (dashboardBase && !deadline.aborted) dashboardLoadFailed = true;
      throw error;
    }
    deadline.throwIfAborted();
    return state;
  },
  async mutate(operation, body) {
    const response = await fetch(operation === 'login' ? '/session' : '/logout', {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', 'X-HomeHub-LAN': 'portal' },
    });
    return response.status;
  },
  render(view) {
    const authenticated = view.kind === 'authenticated';
    apps.hidden = shortcuts.hidden = !authenticated;
    manage.hidden = !(authenticated && view.status.manage);
    remoteDesktop.allow(authenticated && view.status.remoteDesktop);
    loginHelp.hidden = !(view.kind === 'guest' && view.refused);
    dashboard?.renderDashboard(authenticated ? view.status.apps : null, authenticated ? view.status.role : 'view',
      dashboardBase ? dashboardBase + 'gateway-icons.svg' : undefined);
    login.hidden = !(view.kind === 'guest' || (view.kind === 'unavailable' && !view.canLogout) || (view.kind === 'mutating' && view.operation === 'login'));
    login.querySelector('button').disabled = view.kind === 'mutating';
    logout.hidden = !(authenticated || view.kind === 'logoutFailed' || (view.kind === 'unavailable' && view.canLogout) || (view.kind === 'mutating' && view.operation === 'logout'));
    logout.disabled = view.kind === 'mutating';
    notice.textContent = authenticated ? (view.status.apps.length ? '' : 'אין אפליקציות זמינות לחשבון זה.') :
      view.kind === 'unavailable' && dashboardLoadFailed ? 'לא ניתן לטעון את גרסת הממשק של לשונית זו. רעננו את הדף ידנית כדי לטעון את הגרסה הזמינה.' : view.message;
  },
});
login.addEventListener('submit', event => {
  event.preventDefault();
  const values = new FormData(login);
  login.elements.key.value = '';
  void session.action('login', { name: values.get('account'), key: values.get('key'), remember: values.has('remember') });
});
logout.addEventListener('click', () => { void session.action('logout', {}); });
function initialStatus() {
  return session.resume().finally(() => {
    if (cloudOrigin && window.parent !== window) {
      window.parent.postMessage({ type: 'homehub:gateway-ready', version: 1, path: scope === 'tailnet' ? 'remote' : 'local' }, cloudOrigin);
    }
  });
}
window.addEventListener('pagehide', () => {
  login.elements.key.value = '';
  session.suspend();
});
window.addEventListener('pageshow', event => { if (event.persisted) void initialStatus(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void session.tick(); });
setInterval(() => { if (!document.hidden) void session.tick(); }, 5000);
void initialStatus();
`;
