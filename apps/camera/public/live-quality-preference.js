// One atomic preference record: a default and optional per-camera overrides.
// Before the first explicit bulk choice, honor existing individual preferences.
export const liveQualityKey = 'camera-hub.live-quality.v1';
/** @typedef {'auto' | 'high' | 'low'} LiveQuality */
/** @param {unknown} value @returns {value is LiveQuality} */
export const validLiveQuality = value => value === 'auto' || value === 'high' || value === 'low';
/** @param {string} id */
const legacyKey = id => 'camera-hub.quality.' + id;

/** @typedef {{default: LiveQuality | null, overrides: Map<string, LiveQuality>}} State */
/** @param {string | null | undefined} raw @returns {State | undefined} */
function decode(raw) {
  try {
    const data = JSON.parse(raw ?? 'null');
    if (!data || (data.default !== null && !validLiveQuality(data.default)) || !Array.isArray(data.overrides)) return;
    return {
      default: data.default,
      overrides: new Map(
        data.overrides.filter(
          /** @param {unknown} entry @returns {entry is [string, LiveQuality]} */
          entry =>
            Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && validLiveQuality(entry[1]),
        ),
      ),
    };
  } catch {
    /* Invalid storage is treated as absent. */
  }
}
/** @returns {State} */
const empty = () => ({ default: null, overrides: new Map() });

/** @param {Storage | undefined} storage */
export function createLiveQualityPreference(storage) {
  /** @param {string} key */
  const read = key => {
    try {
      return storage?.getItem(key);
    } catch {
      return undefined;
    }
  };
  let state = decode(read(liveQualityKey)) ?? empty();
  function save() {
    try {
      if (!storage) return false;
      storage.setItem(liveQualityKey, JSON.stringify({ default: state.default, overrides: [...state.overrides] }));
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
        window.dispatchEvent(new Event('homehub:preferences-changed'));
      return true;
    } catch {
      return false;
    }
  }
  return {
    get defaultValue() {
      return state.default ?? 'auto';
    },
    /** @param {string} id @returns {LiveQuality} */
    valueFor(id) {
      const own = state.overrides.get(id);
      if (own) return own;
      if (state.default !== null) return state.default;
      const legacy = read(legacyKey(id));
      return validLiveQuality(legacy) ? legacy : 'auto';
    },
    /** @param {unknown} value */
    setAll(value) {
      if (!validLiveQuality(value)) return false;
      state = { default: value, overrides: new Map() };
      return save();
    },
    /** @param {unknown} id @param {unknown} value */
    setCamera(id, value) {
      if (typeof id !== 'string' || !validLiveQuality(value)) return false;
      state = decode(read(liveQualityKey)) ?? state;
      if (value === state.default) state.overrides.delete(id);
      else state.overrides.set(id, value);
      return save();
    },
    /** @param {string | null} raw */
    sync(raw) {
      const next = decode(raw);
      if (!next && raw !== null) return false;
      state = next ?? empty();
      return true;
    },
  };
}
