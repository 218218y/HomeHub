// One atomic preference record: a default and optional per-camera overrides.
// Before the first explicit bulk choice, honor existing individual preferences.
export const liveQualityKey = 'camera-hub.live-quality.v1';
export const validLiveQuality = value => ['auto', 'high', 'low'].includes(value);
const legacyKey = id => 'camera-hub.quality.' + id;

function decode(raw) {
  try {
    const data = JSON.parse(raw);
    if (!data || (data.default !== null && !validLiveQuality(data.default)) || !Array.isArray(data.overrides)) return;
    return { default: data.default, overrides: new Map(data.overrides.filter(entry =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && validLiveQuality(entry[1]))) };
  } catch { /* Invalid storage is treated as absent. */ }
}
const empty = () => ({ default: null, overrides: new Map() });

export function createLiveQualityPreference(storage) {
  const read = key => { try { return storage?.getItem(key); } catch { return undefined; } };
  let state = decode(read(liveQualityKey)) ?? empty();
  function save() {
    try {
      if (!storage) return false;
      storage.setItem(liveQualityKey, JSON.stringify({ default: state.default, overrides: [...state.overrides] }));
      return true;
    } catch { return false; }
  }
  return {
    get defaultValue() { return state.default ?? 'auto'; },
    valueFor(id) {
      if (state.overrides.has(id)) return state.overrides.get(id);
      if (state.default !== null) return state.default;
      const legacy = read(legacyKey(id));
      return validLiveQuality(legacy) ? legacy : 'auto';
    },
    setAll(value) {
      if (!validLiveQuality(value)) return false;
      state = { default: value, overrides: new Map() };
      return save();
    },
    setCamera(id, value) {
      if (typeof id !== 'string' || !validLiveQuality(value)) return false;
      if (value === state.default) state.overrides.delete(id);
      else state.overrides.set(id, value);
      return save();
    },
    sync(raw) {
      const next = decode(raw);
      if (!next && raw !== null) return false;
      state = next ?? empty();
      return true;
    },
  };
}

// Buttons deliberately allow reapplying the selected default to clear overrides.
export function bindDefaultLiveQuality(root, { initial, change }) {
  const options = [...root.querySelectorAll('button[value]')];
  function render(value) {
    for (const option of options) option.setAttribute('aria-pressed', String(option.value === value));
  }
  for (const option of options) option.addEventListener('click', () => {
    if (validLiveQuality(option.value)) change(option.value);
  });
  render(initial);
  return { render };
}
