import { cloudOrigin, gatewayOrigin } from './site-config.js';
const connect = document.querySelector('#connect');
const header = document.querySelector('#connection-header');
let frame = document.querySelector('#gateway');
const emptyFrame = frame.cloneNode();
const direct = document.querySelector('#direct');
const welcome = document.querySelector('#welcome');
const status = document.querySelector('#status');
let attempt;

function replaceFrame() {
  const next = emptyFrame.cloneNode();
  frame.replaceWith(next);
  frame = next;
}

function disconnect(current, message) {
  if (attempt !== current) return;
  clearTimeout(current.timer);
  attempt = undefined;
  replaceFrame();
  header.hidden = false;
  welcome.hidden = false;
  connect.textContent = 'התחברות לבית';
  status.textContent = message;
}
if (location.origin !== cloudOrigin) {
  status.textContent = 'כתובת האתר אינה תואמת להגדרות הבנייה. יש לפתוח את הדומיין שהוגדר.';
} else {
  direct.href = gatewayOrigin + '/';
  direct.hidden = false;
  emptyFrame.setAttribute('allow', `microphone ${gatewayOrigin}; fullscreen ${gatewayOrigin}; local-network ${gatewayOrigin}; local-network-access ${gatewayOrigin}; loopback-network ${gatewayOrigin}`);
  connect.disabled = false;
  window.addEventListener('message', event => {
    const current = attempt;
    if (!current || current.ready || event.origin !== gatewayOrigin || !current.frame.contentWindow || event.source !== current.frame.contentWindow ||
        event.data?.type !== 'homehub:gateway-ready' || event.data.version !== 1) return;
    clearTimeout(current.timer);
    current.ready = true;
    const focusGateway = document.activeElement === connect || document.activeElement === direct;
    welcome.hidden = true;
    header.hidden = true;
    current.frame.hidden = false;
    if (focusGateway) current.frame.focus();
  });
  function start() {
    if (attempt) return disconnect(attempt, 'החיבור בוטל. אפשר לנסות שוב.');
    // A navigation in the same iframe retains its WindowProxy. A fresh
    // browsing context makes messages queued by an earlier attempt obsolete.
    replaceFrame();
    const current = attempt = { frame, ready: false, timer: undefined };
    connect.textContent = 'ביטול חיבור';
    status.textContent = 'מתחבר לשירות המקומי…';
    frame.src = gatewayOrigin + '/';
    current.timer = setTimeout(() => {
      if (!current.ready) disconnect(current, 'השער המקומי לא ענה. נסו להתחבר שוב או פתחו אותו בלשונית נפרדת לבדיקת החיבור.');
    }, 25000);
  }
  connect.addEventListener('click', start);
  window.addEventListener('pagehide', () => {
    if (attempt && !attempt.ready) disconnect(attempt, 'החיבור הופסק במעבר מהדף. אפשר להתחבר שוב.');
  });
  // Try the local service immediately; the visible retry button remains available
  // if the browser requires a user gesture or the service is offline.
  start();
}
