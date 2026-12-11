import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { retryFileAccess, writeAtomicJson } from './atomic-json.mjs';
import { manifestName, readBounded, signatureName, WebUiReleaseError, verifyWebUi } from './web-ui-release.mjs';

const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const empty = Object.freeze({ active: null, previous: null, highest: 0 });
// The cache has one owning process. In that process even distinct
// handles for the same cache must serialize pointer changes.
const pending = new Map();
function serialize(directory, operation) {
  const next = (pending.get(directory) ?? Promise.resolve()).catch(() => {}).then(operation);
  pending.set(directory, next);
  const release = () => { if (pending.get(directory) === next) pending.delete(directory); };
  void next.then(release, release);
  return next;
}

async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory()) throw new WebUiReleaseError('Invalid Web UI cache directory');
  return realpath(path);
}

async function persisted(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); }
  finally { await file.close(); }
}

export async function openWebUiCache(root, policy) {
  const workspace = await directory(root, true);
  const releases = await directory(join(workspace, 'releases'), true);
  const statePath = join(workspace, 'selection.json');
  const verification = { ...policy };
  async function state() {
    const stat = await lstat(statePath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) return empty;
    if (!stat.isFile() || stat.size > 512) throw new WebUiReleaseError('Invalid Web UI cache pointer');
    const row = JSON.parse((await readBounded(workspace, 'selection.json', 512)).toString('utf8'));
    if (!row || Object.keys(row).length !== 3 || (row.active !== null && !validId(row.active)) ||
        (row.previous !== null && (!validId(row.previous) || row.previous === row.active)) ||
        (row.active === null && row.previous !== null) || !Number.isSafeInteger(row.highest) || row.highest < 1) {
      throw new WebUiReleaseError('Invalid Web UI cache pointer');
    }
    return row;
  }

  async function verifySlot(id, highest) {
    const snapshot = await verifyWebUi(join(releases, id), verification);
    if (snapshot.id !== id || snapshot.release.sequence > highest) throw new WebUiReleaseError('Invalid Web UI cache slot');
    return snapshot;
  }

  async function stage(snapshot) {
    const target = join(releases, snapshot.id);
    const exists = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (exists && await verifySlot(snapshot.id, snapshot.release.sequence).catch(() => null)) return;
    const temporary = await mkdtemp(join(releases, '.stage-'));
    let quarantine;
    try {
      for (const [name, bytes] of snapshot.files) await persisted(join(temporary, name), bytes);
      await persisted(join(temporary, manifestName), snapshot.manifest);
      await persisted(join(temporary, signatureName), snapshot.signature);
      if (exists) {
        quarantine = await mkdtemp(join(releases, '.stage-'));
        await retryFileAccess(() => rename(target, join(quarantine, 'invalid')));
      }
      await retryFileAccess(() => rename(temporary, target));
      await verifySlot(snapshot.id, snapshot.release.sequence);
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
      if (quarantine) await rm(quarantine, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function snapshot(selection) {
    for (const id of [selection.active, selection.previous]) {
      if (!id) continue;
      const verified = await verifySlot(id, selection.highest).catch(() => null);
      if (verified) return verified;
    }
    return null;
  }

  async function commit(selection) {
    await writeAtomicJson(statePath, selection);
    // Version files already issued to a document remain in the gateway's
    // bounded memory cache. Only active and rollback slots belong on disk.
    const entries = await readdir(releases, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && (validId(entry.name) || /^\.stage-[A-Za-z0-9]{6}$/.test(entry.name)) &&
          entry.name !== selection.active && entry.name !== selection.previous) {
        await rm(join(releases, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return {
    async snapshot(id) {
      const current = await state().catch(() => empty);
      if (id === undefined) return snapshot(current);
      return validId(id) && (id === current.active || id === current.previous)
        ? verifySlot(id, current.highest).catch(() => null) : null;
    },
    async status() {
      const current = await state();
      const active = await snapshot(current);
      const previous = current.previous && await verifySlot(current.previous, current.highest).catch(() => null);
      return { current: active?.release ?? null, previous: previous?.id !== active?.id ? previous?.release ?? null : null,
        highest: current.highest, configuredRelease: current.active, serving: active?.id ?? null };
    },
    activate(source) {
      return serialize(workspace, async () => {
        const current = await state();
        const next = await verifyWebUi(source, verification);
        if (current.active === next.id && next.release.sequence === current.highest) {
          await stage(next);
          return next.id;
        }
        if (next.release.sequence <= current.highest) throw new WebUiReleaseError('Web UI update would replay an earlier release');
        const lastKnownGood = await snapshot(current);
        await stage(next);
        await commit({ active: next.id, previous: lastKnownGood?.id ?? null, highest: next.release.sequence });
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
