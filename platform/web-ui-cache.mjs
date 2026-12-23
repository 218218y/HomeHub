// @ts-check
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { retryFileAccess, writeAtomicJson } from './atomic-json.mjs';
import { manifestName, readBounded, signatureName, WebUiReleaseError, verifyWebUi } from './web-ui-release.mjs';

/**
 * @typedef {{ active: string | null, previous: string | null, highest: number, retained?: string[] }} Selection
 * @typedef {Awaited<ReturnType<typeof verifyWebUi>>} Snapshot
 */

/** @param {unknown} id @returns {id is string} */
const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
/** @type {Readonly<Selection>} */
const empty = Object.freeze({ active: null, previous: null, highest: 0 });
// The cache has one owning process. In that process even distinct
// handles for the same cache must serialize pointer changes.
/** @type {Map<string, Promise<unknown>>} */
const pending = new Map();
/**
 * @template T
 * @param {string} directory
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
function serialize(directory, operation) {
  const next = (pending.get(directory) ?? Promise.resolve()).catch(() => {}).then(operation);
  pending.set(directory, next);
  const release = () => {
    if (pending.get(directory) === next) pending.delete(directory);
  };
  void next.then(release, release);
  return next;
}

/** @param {string} path */
async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new WebUiReleaseError('Invalid Web UI cache directory');
  return realpath(path);
}

/**
 * @param {string} path
 * @param {Uint8Array} bytes
 */
async function persisted(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * @param {string} root
 * @param {import('./web-ui-release.mjs').WebUiPolicy} policy
 */
export async function openWebUiCache(root, policy) {
  const workspace = await directory(root, true);
  const releases = await directory(join(workspace, 'releases'), true);
  const statePath = join(workspace, 'selection.json');
  const historyPath = join(workspace, 'history.json');
  const verification = { ...policy };
  // Preview retains its original two disk slots. Installed gateways retain
  // four additional releases for late login and delayed asset requests.
  const retainedLimit = policy.channel === 'gateway' ? 4 : 0;
  /** @type {Map<string, Promise<Snapshot>>} */
  const inFlight = new Map();
  const ids = (/** @type {Readonly<Selection>} */ selection) =>
    /** @type {string[]} */ ([selection.active, selection.previous, ...(selection.retained ?? [])].filter(Boolean));

  /**
   * @param {string} name
   * @param {number} limit
   */
  async function optionalJson(name, limit) {
    const bytes = await readBounded(workspace, name, limit).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (bytes === null) return undefined;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }

  async function history() {
    const row = await optionalJson('history.json', 128);
    if (row === undefined) return 0;
    if (!row || Object.keys(row).length !== 1 || !Number.isSafeInteger(row.highest) || row.highest < 1) {
      throw new WebUiReleaseError('Invalid Web UI cache history');
    }
    return row.highest;
  }

  /** @returns {Promise<Selection | null>} */
  async function readSelection() {
    const row = await optionalJson('selection.json', 1024);
    if (row === undefined) return null;
    if (
      !row ||
      Object.keys(row).some(key => !['active', 'previous', 'highest', 'retained'].includes(key)) ||
      (row.active !== null && !validId(row.active)) ||
      (row.previous !== null && (!validId(row.previous) || row.previous === row.active)) ||
      (row.active === null && row.previous !== null) ||
      !Number.isSafeInteger(row.highest) ||
      row.highest < 1 ||
      (row.retained !== undefined &&
        (!Array.isArray(row.retained) ||
          row.retained.length > retainedLimit ||
          row.retained.some((/** @type {unknown} */ id) => !validId(id)) ||
          row.active === null ||
          new Set(ids(row)).size !== ids(row).length))
    ) {
      throw new WebUiReleaseError('Invalid Web UI cache pointer');
    }
    return row;
  }

  /** @returns {Promise<Readonly<Selection>>} */
  async function state() {
    const highest = await history();
    const row = await readSelection();
    if (!row) {
      // An absent pointer is initial state only if there is no committed
      // history and no installed release left from an interrupted transaction.
      if (highest || (await readdir(releases)).some(validId))
        throw new WebUiReleaseError('Missing Web UI cache pointer');
      return empty;
    }
    if (highest && row.highest !== highest) throw new WebUiReleaseError('Web UI cache pointer disagrees with history');
    return row;
  }

  // Migrate an existing valid pointer, including an explicit factory state.
  // Invalid state stays unavailable; do not silently create a new trust floor.
  await serialize(workspace, async () => {
    const row = await state().catch(() => null);
    if (row?.highest && !(await history())) await writeAtomicJson(historyPath, { highest: row.highest });
  });

  /**
   * @param {string} id
   * @param {number} highest
   */
  async function verifySlot(id, highest) {
    // Share only in-flight verification. Completed bytes must not bypass
    // integrity checks or continue to serve an explicitly withdrawn release.
    let task = inFlight.get(id);
    if (!task) {
      task = verifyWebUi(join(releases, id), verification);
      inFlight.set(id, task);
      const release = () => {
        if (inFlight.get(id) === task) inFlight.delete(id);
      };
      void task.then(release, release);
    }
    const snapshot = await task;
    if (snapshot.id !== id || snapshot.release.sequence > highest)
      throw new WebUiReleaseError('Invalid Web UI cache slot');
    return snapshot;
  }

  /** @param {Snapshot} snapshot */
  async function stage(snapshot) {
    const target = join(releases, snapshot.id);
    const exists = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (exists && (await verifySlot(snapshot.id, snapshot.release.sequence).catch(() => null))) return;
    const temporary = await mkdtemp(join(releases, '.stage-'));
    /** @type {string | undefined} */
    let quarantine;
    try {
      for (const [name, bytes] of snapshot.files) await persisted(join(temporary, name), bytes);
      await persisted(join(temporary, manifestName), snapshot.manifest);
      await persisted(join(temporary, signatureName), snapshot.signature);
      if (exists) {
        const holding = (quarantine = await mkdtemp(join(releases, '.stage-')));
        await retryFileAccess(() => rename(target, join(holding, 'invalid')));
      }
      await retryFileAccess(() => rename(temporary, target));
      await verifySlot(snapshot.id, snapshot.release.sequence);
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
      if (quarantine) await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** @param {Readonly<Selection>} selection */
  async function snapshot(selection) {
    for (const id of [selection.active, selection.previous]) {
      if (!id) continue;
      const verified = await verifySlot(id, selection.highest).catch(() => null);
      if (verified) return verified;
    }
    return null;
  }

  /** @param {Selection} selection */
  async function commit(selection) {
    // Persist the independent high-water mark before changing the pointer.
    // If interrupted between these writes, serving fails closed; explicit
    // import of a newer signed release can recover without lowering history.
    const highest = await history();
    if (selection.highest < highest) throw new WebUiReleaseError('Web UI update would replay an earlier release');
    if (selection.highest > highest) await writeAtomicJson(historyPath, { highest: selection.highest });
    await writeAtomicJson(statePath, selection);
    const keep = new Set(ids(selection));
    const entries = await readdir(releases, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        (validId(entry.name) || /^\.stage-[A-Za-z0-9]{6}$/.test(entry.name)) &&
        !keep.has(entry.name)
      ) {
        await rm(join(releases, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return {
    /** @param {string} [id] */
    async snapshot(id) {
      const current = await serialize(workspace, state).catch(() => empty);
      const result =
        id === undefined
          ? await snapshot(current)
          : validId(id) && ids(current).includes(id)
            ? await verifySlot(id, current.highest).catch(() => null)
            : null;
      if (!result) return null;
      // Fence a read crossing a concurrent rollback/factory/activation.
      const latest = await serialize(workspace, state).catch(() => empty);
      const allowed = id === undefined ? [latest.active, latest.previous] : ids(latest);
      return allowed.includes(result.id) && result.release.sequence <= latest.highest ? result : null;
    },
    async status() {
      const current = await state();
      const active = await snapshot(current);
      const previous = current.previous ? await verifySlot(current.previous, current.highest).catch(() => null) : null;
      return {
        current: active?.release ?? null,
        previous: previous?.id !== active?.id ? (previous?.release ?? null) : null,
        highest: current.highest,
        configuredRelease: current.active,
        serving: active?.id ?? null,
      };
    },
    /** @param {string | Map<string, Buffer>} source */
    activate(source, { recover = false } = {}) {
      return serialize(workspace, async () => {
        const current = await state().catch(async error => {
          if (!recover) throw error;
          const highest = await history();
          if (!highest) throw error;
          // The surviving history is authoritative, not a corrupt/stale pointer.
          return { ...empty, highest };
        });
        const next = await verifyWebUi(source, verification);
        if (current.active === next.id && next.release.sequence === current.highest) {
          await stage(next);
          return next.id;
        }
        if (next.release.sequence <= current.highest)
          throw new WebUiReleaseError('Web UI update would replay an earlier release');
        const lastKnownGood = await snapshot(current);
        await stage(next);
        const retained = [...new Set(ids(current))]
          .filter(
            id =>
              id !== next.id &&
              id !== lastKnownGood?.id &&
              (id !== current.active || lastKnownGood?.id === current.active),
          )
          .slice(0, retainedLimit);
        await commit({
          active: next.id,
          previous: lastKnownGood?.id ?? null,
          highest: next.release.sequence,
          ...(retained.length ? { retained } : {}),
        });
        return next.id;
      });
    },
    rollback({ factory = false } = {}) {
      return serialize(workspace, async () => {
        const current = await state();
        if (factory) {
          if (current.highest) await commit({ active: null, previous: null, highest: current.highest });
          return null;
        }
        if (!current.previous) throw new WebUiReleaseError('No compatible Web UI release to restore');
        await verifySlot(current.previous, current.highest);
        await commit({ active: current.previous, previous: null, highest: current.highest });
        return current.previous;
      });
    },
  };
}
