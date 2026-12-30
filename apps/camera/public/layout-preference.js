export const layoutKey = 'camera-hub.layout.v1';
export const layoutLimit = 6;
const storageLimit = 65536;

/** @typedef {'auto'|'1'|'2'|'3'|'4'} Columns */
/** @typedef {'keep'|'balanced'|'economy'} Policy */
/** @typedef {'xiaomi'|'go2rtc'} Engine */
/** @typedef {Record<string,string[]>} RoomOrders */
/** @typedef {{name:string,columns:Columns,order:string[],large:string[],roomOrders?:RoomOrders}} SavedLayout */
/** @typedef {{columns:Columns,order:string[],large:Set<string>,roomOrders:RoomOrders,policy:Policy,engine:Engine,volume:number,audioByDefault:boolean,dualView:boolean,resumeSelection:boolean,selected:Set<string>,layouts:SavedLayout[]}} Preferences */
/** @typedef {Record<string,unknown>} JsonRecord */

/** @param {unknown} value @returns {value is JsonRecord} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is Columns} */
function column(value) {
  return value === 'auto' || value === '1' || value === '2' || value === '3' || value === '4';
}
/** @param {unknown} value @returns {value is number} */
function volume(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}
/** @param {unknown} value @returns {value is string[]} */
function ids(value) {
  return Array.isArray(value) && value.every(id => typeof id === 'string');
}
/** @param {unknown} value @returns {string[]} */
function uniqueIds(value) {
  return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string'))] : [];
}

/** @param {unknown} value @returns {RoomOrders} */
function roomOrders(value) {
  return Object.fromEntries(
    record(value)
      ? Object.entries(value).flatMap(([room, items]) =>
          room.trim() && room.length <= 80 && ids(items) && items.length ? [[room, uniqueIds(items)]] : [],
        )
      : [],
  );
}

/** @param {unknown} raw @returns {JsonRecord|null} */
export function parseLayout(raw) {
  try {
    if (typeof raw !== 'string' || !raw || raw.length > storageLimit) return null;
    /** @type {unknown} */
    const layout = JSON.parse(raw);
    return record(layout) ? layout : null;
  } catch {
    return null;
  }
}

// Keep the historical migration rules. Only versioned explicit choices opt in
// to the old balanced policy or the go2rtc engine.
/** @param {JsonRecord|null} [layout] @returns {Policy} */
export function savedStreamPolicy(layout) {
  const value = layout?.policy;
  if (value === 'economy' || value === 'keep' || (value === 'balanced' && layout?.policyVersion === 1)) return value;
  return 'keep';
}
/** @param {JsonRecord|null} [layout] @returns {Engine} */
export function savedLiveEngine(layout) {
  return layout?.enginePreferenceVersion === 1 && layout.engine === 'go2rtc' ? 'go2rtc' : 'xiaomi';
}
/** @param {JsonRecord|null} [layout] */
export function savedDualView(layout) {
  return layout?.dualView !== false;
}
/** @param {JsonRecord|null} [layout] */
export function defaultCameraAudio(layout) {
  return layout?.audioByDefault !== false;
}
export function savedCameraAudio() {
  try {
    return defaultCameraAudio(parseLayout(localStorage.getItem(layoutKey)));
  } catch {
    return true;
  }
}

/** @param {unknown} value @returns {SavedLayout[]} */
function savedLayouts(value) {
  if (!Array.isArray(value)) return [];
  const names = new Set();
  /** @type {SavedLayout[]} */
  const result = [];
  for (const item of value) {
    if (
      !record(item) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      item.name.length > 32 ||
      names.has(item.name) ||
      !column(item.columns) ||
      !ids(item.order) ||
      !ids(item.large)
    )
      continue;
    names.add(item.name);
    result.push({
      name: item.name,
      columns: item.columns,
      order: uniqueIds(item.order),
      large: uniqueIds(item.large),
      ...(record(item.roomOrders) && { roomOrders: roomOrders(item.roomOrders) }),
    });
    if (result.length === layoutLimit) break;
  }
  return result;
}

/** @param {unknown} raw @returns {Preferences} */
export function decodeCameraPreferences(raw) {
  const layout = parseLayout(raw);
  return {
    columns: column(layout?.columns) ? layout.columns : 'auto',
    order: uniqueIds(layout?.order),
    large: new Set(uniqueIds(layout?.large)),
    roomOrders: roomOrders(layout?.roomOrders),
    policy: savedStreamPolicy(layout),
    engine: savedLiveEngine(layout),
    audioByDefault: defaultCameraAudio(layout),
    dualView: savedDualView(layout),
    volume: volume(layout?.volume) ? layout.volume : 100,
    resumeSelection: layout?.resumeSelection === true,
    selected: new Set(uniqueIds(layout?.selected)),
    layouts: savedLayouts(layout?.layouts),
  };
}

/** @param {Pick<Storage,'getItem'>} [storage] @returns {Preferences} */
export function readCameraPreferences(storage) {
  try {
    return decodeCameraPreferences((storage ?? localStorage).getItem(layoutKey));
  } catch {
    return decodeCameraPreferences(null);
  }
}

/** @param {Preferences} preferences @param {string[]} order */
export function encodeCameraPreferences(preferences, order) {
  const serialized = JSON.stringify({
    columns: preferences.columns,
    order: uniqueIds(order),
    large: [...preferences.large],
    roomOrders: preferences.roomOrders,
    policy: preferences.policy,
    policyVersion: 1,
    engine: preferences.engine,
    enginePreferenceVersion: 1,
    audioByDefault: preferences.audioByDefault,
    dualView: preferences.dualView,
    volume: preferences.volume,
    resumeSelection: preferences.resumeSelection,
    selected: [...preferences.selected],
    layouts: preferences.layouts,
  });
  if (serialized.length > storageLimit) throw new RangeError('Camera preferences exceed storage limit');
  return serialized;
}

// Reorder the available cameras in their existing slots, leaving temporarily
// missing cameras in place. Newly discovered cameras receive the remaining slots.
/** @param {string[]} saved @param {string[]} visible */
export function reorderedCameras(saved, visible) {
  const moved = new Set(visible);
  let next = 0;
  const order = uniqueIds(saved).map(id => (moved.has(id) ? (visible[next++] ?? id) : id));
  return [...order, ...visible.slice(next)];
}

/** @param {Storage} storage @param {Preferences} current @param {(keyof Preferences)[]} fields @param {string} [room] */
export function persistCameraChanges(storage, current, fields, room) {
  const latest = decodeCameraPreferences(storage.getItem(layoutKey));
  for (const field of fields) {
    if (field === 'roomOrders' && room && Array.isArray(current.roomOrders[room])) {
      latest.roomOrders = { ...latest.roomOrders, [room]: current.roomOrders[room] };
    } else Object.assign(latest, { [field]: current[field] });
  }
  storage.setItem(layoutKey, encodeCameraPreferences(latest, latest.order));
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
    window.dispatchEvent(new Event('homehub:preferences-changed'));
}
