import { cloudOrigin, gatewayOrigin } from './site-config.js';
const connect = document.querySelector('#connect');
const frame = document.querySelector('#gateway');
const direct = document.querySelector('#direct');
const welcome = document.querySelector('#welcome');
const status = document.querySelector('#status');
let timer;
let active = false;
let ready = false;
function disconnect(message) {
  clearTimeout(timer);
  active = ready = false;
  frame.hidden = true;
  frame.removeAttribute('src');
  welcome.hidden = false;
  connect.textContent = 'התחברות לבית';
  status.textContent = message;
}
if (location.origin !== cloudOrigin) {
  status.textContent = 'כתובת האתר אינה תואמת להגדרות הבנייה. יש לפתוח את הדומיין שהוגדר.';
} else {
  direct.href = gatewayOrigin + '/';
  direct.hidden = false;
  frame.setAttribute('allow', `fullscreen ${gatewayOrigin}; local-network ${gatewayOrigin}; local-network-access ${gatewayOrigin}; loopback-network ${gatewayOrigin}`);
  connect.disabled = false;
  status.textContent = 'לחצו להתחברות לשירות המקומי.';
  window.addEventListener('message', event => {
    if (!active || event.origin !== gatewayOrigin || event.source !== frame.contentWindow ||
        event.data?.type !== 'homehub:gateway-ready' || event.data.version !== 1) return;
    clearTimeout(timer);
    ready = true;
    welcome.hidden = true;
    frame.hidden = false;
    connect.textContent = 'ניתוק תצוגה';
  });
  connect.addEventListener('click', () => {
    if (active) return disconnect('התצוגה נותקה. יציאה מהחשבון מתבצעת מתוך HomeHub.');
    active = true;
    ready = false;
    connect.textContent = 'ביטול חיבור';
    status.textContent = 'מתחבר לשירות המקומי…';
    frame.hidden = false;
    frame.src = gatewayOrigin + '/';
    timer = setTimeout(() => {
      if (!ready) disconnect('לא התקבל אישור מהשירות המקומי. בדקו DNS, תעודה, הרשאת רשת והפעלת HomeHub, או נסו פתיחה ישירה.');
    }, 25000);
  });
}
