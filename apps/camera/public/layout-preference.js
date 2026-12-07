export const layoutKey = 'camera-hub.layout.v1';
export const themeKey = 'camera-hub.theme';
export const columns = new Set(['auto', '1', '2', '3', '4']);

export function parseLayout(raw) {
  try {
    if (!raw || raw.length > 65536) return null;
    const layout = JSON.parse(raw);
    return layout && typeof layout === 'object' && !Array.isArray(layout) ? layout : null;
  } catch {
    return null;
  }
}

// Missing or invalid legacy values opt in; only explicit false disables audio.
export function defaultCameraAudio(layout) { return layout?.audioByDefault !== false; }
export function savedCameraAudio() {
  try { return defaultCameraAudio(parseLayout(localStorage.getItem(layoutKey))); }
  catch { return true; }
}
export function validLayout(raw) {
  const layout = parseLayout(raw);
  const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string');
  return layout !== null && (columns.has(layout.columns) || ids(layout.order) || ids(layout.large) ||
    ids(layout.selected) || Array.isArray(layout.layouts) ||
    ['keep', 'balanced', 'economy'].includes(layout.policy) || ['xiaomi', 'go2rtc'].includes(layout.engine) ||
    typeof layout.audioByDefault === 'boolean' || typeof layout.dualView === 'boolean' || typeof layout.groupRooms === 'boolean' || typeof layout.resumeSelection === 'boolean' ||
    (Number.isInteger(layout.volume) && layout.volume >= 0 && layout.volume <= 100));
}
