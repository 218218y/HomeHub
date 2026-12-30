// Only presentation values shared by the two gateway origins in this browser.
// Run in the authenticated portal before importing its dashboard, and in
// mounted pages to publish explicit edits without scanning unrelated storage.
export const browserPreferences = `
(() => {
  const site = document.querySelector('meta[name="homehub-cloud-origin"]')?.content;
  if (!site || window.parent === window || window.parent !== window.top) return;
  const keys = [
    'camera-hub.layout.v1','camera-hub.live-quality.v1','climate.device-display.v1',
    'lighting.transition-ms.v1','switcher-filter','aircare.lastDevice',
    'dreame.controls.width','dreame.controls.collapsed','dreame.lang',
    'homehub.shortcut-order.v1','homehub.browser-palette.v1',
    ...['camera-hub','homehub','switcher','aircare','climate.display','dreame'].map(name =>
      name + (name === 'switcher' || name === 'aircare' || name === 'climate.display' ? '-theme' : '.theme') + '.override.v1'),
    ...['camera','climate','lighting','switcher','aircare','dreame'].map(app => 'homehub.gateway.shortcuts.v1.' + app)
  ];
  const type = 'homehub:browser-preferences';
  const previous = new Map();
  function read(key) {
    if (key === 'homehub.browser-palette.v1') {
      const prefix = 'homehub_palette_v1_' + (location.port || '443') + '=';
      const cookie = document.cookie.split(';').map(item => item.trim()).find(item => item.startsWith(prefix));
      return cookie ? cookie.slice(prefix.length).split('.').slice(0,2).join('.') : null;
    }
    const value = localStorage.getItem(key);
    return value && value.length > 65536 ? undefined : value;
  }
  function publish() {
    try {
      const changes = [];
      for (const key of keys) {
        const value = read(key);
        if (value === undefined || previous.get(key) === value) continue;
        changes.push([key, previous.get(key), value]);
        previous.set(key, value);
      }
      if (changes.length) parent.postMessage({type,version:1,changes},site);
    } catch { /* Storage can be disabled independently on each origin. */ }
  }
  try { for (const key of keys) previous.set(key,read(key)); } catch { return; }
  for (const event of ['homehub:preferences-changed','homehub:shortcuts-changed','pagehide','visibilitychange'])
    window.addEventListener(event, publish);
  window.addEventListener('storage', event => {
    if (keys.includes(event.key)) previous.set(event.key, read(event.key));
  });
  let ready;
  window.homeHubReadPreferences = () => ready ??= new Promise(resolve => {
    const request = crypto.randomUUID();
    function done() {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      resolve();
    }
    function receive(event) {
      const data = event.data;
      if (event.source !== parent || event.origin !== site || data?.type !== type ||
          data.version !== 1 || data.request !== request || !Array.isArray(data.entries)) return;
      for (const entry of data.entries) {
        if (!Array.isArray(entry)) continue;
        const [key,value] = entry;
        if (!keys.includes(key) || !(value === null || (typeof value === 'string' && value.length <= 65536))) continue;
        try {
          const current = read(key);
          if (current !== initial.get(key) || current === value || current === undefined) continue;
          // Keep the old route-specific choice for recovery on first migration.
          const backup = 'homehub.before-shared.v1.' + key;
          if (current !== null && localStorage.getItem(backup) === null) localStorage.setItem(backup,current);
          if (key === 'homehub.browser-palette.v1') {
            if (typeof value !== 'string' || !/^(light|dark)[.][a-f0-9]{32}$/.test(value)) continue;
            const port = location.port || '443';
            document.cookie = 'homehub_palette_v1_' + port + '=' + value + '.' + port + '; Path=/; Max-Age=34560000; SameSite=Strict; Secure';
          } else if (value === null && key === 'aircare.lastDevice') localStorage.removeItem(key);
          else if (value === null) continue;
          else localStorage.setItem(key,value);
          previous.set(key,value);
        } catch { /* Do not overwrite this preference if its backup failed. */ }
      }
      window.homeHubPresentation?.restore();
      done();
    }
    const initial = new Map(previous);
    const timer = setTimeout(done, 800);
    window.addEventListener('message',receive);
    parent.postMessage({type,version:1,request,entries:[...initial].filter(([,v])=>typeof v === 'string')},site);
  });
})();
`;
