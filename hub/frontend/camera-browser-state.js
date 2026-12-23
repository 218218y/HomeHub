// The server limits embedding to the configured camera origin. The browser
// does not send storage unless that parent also confirms its origin.
const camera = new URL(document.referrer || location.href).origin;
if (parent !== window && camera !== location.origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(camera)) {
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== camera || event.data !== 'homehub-camera-preferences') return;
    const values = {};
    let available = true;
    for (const key of ['camera-hub.layout.v1', 'camera-hub.theme']) {
      try {
        const value = localStorage.getItem(key);
        if (value && value.length <= 65536) values[key] = value;
      } catch {
        available = false;
      }
    }
    parent.postMessage({ type: 'homehub-camera-preferences', available, values }, camera);
  });
}
