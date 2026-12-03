import { home } from './runtime.js';

const keys = ['camera-hub.layout.v1', 'camera-hub.theme'];
const marker = 'camera-hub.homehub-migration';
let hasLayout = false;
try { hasLayout = localStorage.getItem(keys[0]) !== null; } catch { /* Use the session defaults. */ }

async function migrate() {
  try {
    if (home === location.origin || localStorage.getItem(marker) === home ||
        (hasLayout && localStorage.getItem(keys[1]) !== null)) return;
  } catch { return; }
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.referrerPolicy = 'origin';
  frame.title = 'העברת העדפות מצלמות';
  frame.src = home + '/camera-browser-state';
  await new Promise(resolve => {
    function finish() {
      clearTimeout(timeout);
      removeEventListener('message', receive);
      frame.remove();
      resolve();
    }
    function receive(event) {
      if (event.source !== frame.contentWindow || event.origin !== home ||
          event.data?.type !== 'homehub-camera-preferences') return;
      try {
        for (const key of keys) {
          const value = event.data.values?.[key];
          if (typeof value === 'string' && value.length <= 65536 && localStorage.getItem(key) === null) {
            localStorage.setItem(key, value);
          }
        }
        localStorage.setItem(marker, home);
        window.homeHubPresentation?.restore();
      } catch { /* Browser storage may be blocked. */ }
      finish();
    }
    const timeout = setTimeout(finish, 1000);
    frame.addEventListener('load', () => frame.contentWindow?.postMessage('homehub-camera-preferences', home));
    addEventListener('message', receive);
    document.body.append(frame);
  });
}

export const browserState = migrate();
export const layoutState = hasLayout ? undefined : browserState;
