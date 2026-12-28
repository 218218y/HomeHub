import { readJson } from './bounded-json.js';
import { checked } from './camera-http.js';

/** @typedef {'go2rtc'|'xiaomi'} Source */
/** @typedef {'fresh'|'empty'|'stale'|'unavailable'} SourceState */
/** @typedef {'recordings'|'move'|'direct'|'locate'|'settings'|'power'|'powerPending'|'poweredOff'|'eventMetadata'|'liveQuality'|'originalHighProfile'|'catalogWarmup'|'catalogLiveTrial'|'liveRecording'|'go2rtcRecording'|'archiveRecording'|'sharedLive'|'talk'|'talkWideband'|'talkPCMA'|'missingFromAccount'|'archiveLocalPilot'} Capability */
/** @typedef {Partial<Record<Capability, boolean>> & {id?:string, group?:string, displayName?:string, addressStatus?:'unknown'|'recovering'|'ready'}} Features */
/** @typedef {{id:string, name:string, layoutId:string, alias?:string, room?:string, membership?:Source[], features?:Features, go2rtcAvailable?:boolean, go2rtcConfigured?:boolean}} CameraRow */
/** @typedef {{cameras:CameraRow[], inventoryAvailable:boolean, go2rtcAvailable:boolean, sources?:Record<Source, SourceState>, revision?:string, presentationIssue?:'presentationInvalid'|'presentationUnreadable'|'presentationConflict'|null}} Inventory */

const invalid = () => new Error('רשימת המצלמות שהתקבלה אינה תקינה. נסו לרענן.');
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is string} */
function text(value) {
  return typeof value === 'string' && !/[\u0000-\u001f\u007f]/u.test(value);
}
/** @param {unknown} value @returns {value is Source} */
function source(value) {
  return value === 'go2rtc' || value === 'xiaomi';
}
/** @param {unknown} value @returns {value is SourceState} */
function sourceState(value) {
  return value === 'fresh' || value === 'empty' || value === 'stale' || value === 'unavailable';
}
/** @param {unknown} value @returns {value is string} */
export function cameraLayoutId(value) {
  return typeof value === 'string' && /^(?:device-)?[a-f0-9]{24}$/.test(value);
}
/** @type {readonly Capability[]} */
const capabilities = [
  'recordings',
  'move',
  'direct',
  'locate',
  'settings',
  'power',
  'powerPending',
  'poweredOff',
  'eventMetadata',
  'liveQuality',
  'originalHighProfile',
  'catalogWarmup',
  'catalogLiveTrial',
  'liveRecording',
  'go2rtcRecording',
  'archiveRecording',
  'sharedLive',
  'talk',
  'talkWideband',
  'talkPCMA',
  'missingFromAccount',
  'archiveLocalPilot',
];

/** @param {unknown} value @param {string} id @returns {Features} */
function decodeFeatures(value, id) {
  if (!record(value)) throw invalid();
  /** @type {Features} */
  const result = {};
  for (const key of capabilities) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') throw invalid();
    result[key] = flag;
  }
  if (value.id !== undefined) {
    if (value.id !== id) throw invalid();
    result.id = id;
  }
  if (value.group !== undefined) {
    if (!text(value.group) || !value.group || value.group.length > 128) throw invalid();
    result.group = value.group;
  }
  if (value.displayName !== undefined) {
    if (typeof value.displayName !== 'string' || /[\0\r\n]/.test(value.displayName)) throw invalid();
    result.displayName = value.displayName;
  }
  if (value.addressStatus !== undefined) {
    if (value.addressStatus !== 'unknown' && value.addressStatus !== 'recovering' && value.addressStatus !== 'ready')
      throw invalid();
    result.addressStatus = value.addressStatus;
  }
  return result;
}

// Decode the entire snapshot before any card, selection or permission is changed.
// Preview rows are explicitly presentation-only, even if extra fields are present.
/** @param {unknown} value @param {boolean} preview @returns {CameraRow[]} */
function rows(value, preview) {
  if (!Array.isArray(value)) throw invalid();
  const ids = new Set(),
    layouts = new Set();
  return value.map(row => {
    if (
      !record(row) ||
      typeof row.id !== 'string' ||
      !/^[a-f0-9]{24}$/.test(row.id) ||
      typeof row.name !== 'string' ||
      !row.name.length ||
      /[\0\r\n]/.test(row.name) ||
      ids.has(row.id)
    )
      throw invalid();
    const layoutId = row.layoutId === undefined ? row.id : row.layoutId;
    if (!cameraLayoutId(layoutId) || layouts.has(layoutId)) throw invalid();
    ids.add(row.id);
    layouts.add(layoutId);
    /** @type {CameraRow} */
    const result = { id: row.id, name: row.name, layoutId };
    for (const key of /** @type {const} */ (['alias', 'room'])) {
      const label = row[key];
      if (label === undefined) continue;
      if (!text(label) || label.length > 80) throw invalid();
      result[key] = label;
    }
    if (row.membership !== undefined) {
      if (
        !Array.isArray(row.membership) ||
        !row.membership.length ||
        !row.membership.every(source) ||
        new Set(row.membership).size !== row.membership.length
      )
        throw invalid();
      result.membership = [...row.membership];
    }
    if (!preview) {
      for (const key of /** @type {const} */ (['go2rtcAvailable', 'go2rtcConfigured'])) {
        const flag = row[key];
        if (flag === undefined) continue;
        if (typeof flag !== 'boolean') throw invalid();
        result[key] = flag;
      }
      if (row.features !== undefined) result.features = decodeFeatures(row.features, row.id);
    }
    return result;
  });
}

/** @param {unknown} value @returns {CameraRow[]} */
export function decodeInventoryPreview(value) {
  if (!record(value)) throw invalid();
  return rows(value.cameras, true);
}

/** @param {unknown} value @returns {Inventory} */
export function decodeInventory(value) {
  if (
    !record(value) ||
    typeof value.inventoryAvailable !== 'boolean' ||
    (value.go2rtcAvailable !== undefined && typeof value.go2rtcAvailable !== 'boolean')
  )
    throw invalid();
  /** @type {Inventory} */
  const result = {
    cameras: rows(value.cameras, false),
    inventoryAvailable: value.inventoryAvailable,
    go2rtcAvailable: value.go2rtcAvailable === true,
  };
  if (value.sources !== undefined) {
    if (!record(value.sources) || !sourceState(value.sources.go2rtc) || !sourceState(value.sources.xiaomi))
      throw invalid();
    result.sources = { go2rtc: value.sources.go2rtc, xiaomi: value.sources.xiaomi };
    const available = (/** @type {SourceState} */ state) => state === 'fresh' || state === 'empty';
    if (
      available(result.sources.xiaomi) !== result.inventoryAvailable ||
      available(result.sources.go2rtc) !== result.go2rtcAvailable
    )
      throw invalid();
  }
  if (value.revision !== undefined) {
    if (typeof value.revision !== 'string' || !/^[a-f0-9]{24}$/.test(value.revision)) throw invalid();
    result.revision = value.revision;
  }
  if (value.presentationIssue !== undefined) {
    const issue = value.presentationIssue;
    if (
      issue !== null &&
      issue !== 'presentationInvalid' &&
      issue !== 'presentationUnreadable' &&
      issue !== 'presentationConflict'
    )
      throw invalid();
    result.presentationIssue = issue;
  }
  // Unverified native inventory is never a source of capabilities.
  if (!result.inventoryAvailable) for (const row of result.cameras) delete row.features;
  return result;
}

// One read per view. Cancel invalidates publication immediately, but does not
// release ownership until fetch/body parsing actually settles. A synchronous
// publisher runs inside the generation check, not after another await.
/** @param {string} mount @param {typeof fetch} [fetcher] @param {string} [shortcut] */
export function createInventoryReader(mount, fetcher = fetch, shortcut) {
  if (shortcut !== undefined && !cameraLayoutId(shortcut)) throw invalid();
  const endpoint = mount + '/api/cameras' + (shortcut ? '?homeShortcut=' + shortcut : '');
  /** @type {AbortController | undefined} */
  let active;
  return {
    cancel() {
      active?.abort();
    },
    /** @param {number} timeout @param {(value:Inventory)=>void} publish @returns {Promise<'published'|'cancelled'|'busy'>} */
    async read(timeout, publish) {
      if (active) return 'busy';
      const owner = new AbortController();
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(timeout)]);
      active = owner;
      /** @type {Response | undefined} */
      let response;
      try {
        response = await fetcher(endpoint, { signal });
        signal.throwIfAborted();
        await checked(response);
        signal.throwIfAborted();
        /** @type {unknown} */
        const data = await readJson(response, signal, 4 * 1024 * 1024);
        signal.throwIfAborted();
        const inventory = decodeInventory(data);
        publish(inventory);
        return 'published';
      } catch (error) {
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
        if (owner.signal.aborted) return 'cancelled';
        throw error;
      } finally {
        if (active === owner) active = undefined;
      }
    },
  };
}

// The live screen must not interpret an unavailable source as a verified
// deletion. Older rows with unknown membership are retained conservatively
// when a source is explicitly uncertain.
/** @param {{id:string,membership?:Source[]|undefined}[]} current @param {CameraRow[]} incoming @param {Inventory['sources']} sources */
export function inventoryChanges(current, incoming, sources) {
  const seen = new Set(incoming.map(row => row.id));
  const uncertain = (/** @type {Source} */ key) => sources?.[key] === 'stale' || sources?.[key] === 'unavailable';
  const pending = [],
    removed = [];
  for (const row of current) {
    if (seen.has(row.id)) continue;
    if ((row.membership ?? ['go2rtc', 'xiaomi']).some(uncertain)) pending.push(row.id);
    else removed.push(row.id);
  }
  return {
    pending,
    removed,
    pendingRows: new Set(
      incoming.filter(row => row.membership?.length && row.membership.every(uncertain)).map(row => row.id),
    ),
  };
}

// The archive uses a streaming HTTP response per camera. On HTTP/1.1,
// reserve the sixth connection for lookups and controls.
export const recordingSelectionLimit = 5;
/** @param {CameraRow} camera */
function physical(camera) {
  return camera.features?.group ?? camera.id;
}
/** @param {CameraRow[]} selected @param {CameraRow} candidate */
export function recordingSelectionBlock(selected, candidate) {
  if (candidate.features?.recordings !== true) return 'unsupported';
  if (selected.some(camera => camera.id === candidate.id)) return 'selected';
  if (selected.some(camera => physical(camera) === physical(candidate))) return 'physical';
  if (selected.length >= recordingSelectionLimit) return 'limit';
  return undefined;
}
/** @param {CameraRow[]} cameras @param {Iterable<string>} requested */
export function initialRecordingSelection(cameras, requested) {
  const available = new Map(cameras.map(camera => [camera.id, camera]));
  /** @type {CameraRow[]} */
  const selected = [];
  for (const id of requested) {
    const camera = available.get(id);
    if (camera && !recordingSelectionBlock(selected, camera)) selected.push(camera);
    if (selected.length >= recordingSelectionLimit) break;
  }
  if (!selected.length) {
    const first = cameras.find(camera => camera.features?.recordings === true);
    if (first) selected.push(first);
  }
  return selected;
}

// Ordering is a permutation of the retained inventory, including rows whose
// source is uncertain. Never reintroduce removed IDs or omit pending cards.
/** @param {{id:string,layoutId:string}[]} inventory @param {string[]} preferred @param {string[]} sourceOrder */
export function orderCameraInventory(inventory, preferred, sourceOrder) {
  const ids = new Set(inventory.map(row => row.id));
  const byLayout = new Map(inventory.map(row => [row.layoutId, row.id]));
  const ordered = preferred.map(key => byLayout.get(key) ?? key);
  return [...new Set([...ordered, ...sourceOrder, ...ids])].filter(id => ids.has(id));
}
