import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicJson } from '../shared/node/atomic-json.mjs';
import { verifyWebUiPreview } from './web-ui-preview.mjs';

const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const empty = Object.freeze({ active: null, previous: null, highest: 0 });
// The preview has one owning Connector process. In that process even distinct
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
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid Web UI cache directory');
  return realpath(path);
}

async function persisted(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); }
  finally { await file.close(); }
}

export async function openWebUiPreviewCache(root, policy) {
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
    if (!stat.isFile() || stat.size > 512) throw new Error('Invalid Web UI cache pointer');
    const row = JSON.parse(await readFile(statePath, 'utf8'));
    if (!row || Object.keys(row).length !== 3 || !validId(row.active) ||
        (row.previous !== null && (!validId(row.previous) || row.previous === row.active)) ||
        !Number.isSafeInteger(row.highest) || row.highest < 1) throw new Error('Invalid Web UI cache pointer');
    return row;
  }

  async function verifySlot(id, highest) {
    const snapshot = await verifyWebUiPreview(join(releases, id), verification);
    if (snapshot.id !== id || snapshot.release.sequence > highest) throw new Error('Invalid Web UI cache slot');
    return snapshot;
  }

  async function stage(snapshot) {
    const target = join(releases, snapshot.id);
    const exists = await lstat(target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!exists) {
      const temporary = await mkdtemp(join(releases, '.stage-'));
      try {
        for (const [name, bytes] of snapshot.files) await persisted(join(temporary, name), bytes);
        await persisted(join(temporary, 'web-ui.json'), snapshot.manifest);
        await persisted(join(temporary, 'web-ui.sig'), snapshot.signature);
        await rename(temporary, target);
      } finally { await rm(temporary, { recursive: true, force: true }); }
    }
    // Also validates an unreferenced slot left by an interrupted activation.
    await verifySlot(snapshot.id, snapshot.release.sequence);
  }

  async function snapshot(selection) {
    for (const id of [selection.active, selection.previous]) {
      if (!id) continue;
      const verified = await verifySlot(id, selection.highest).catch(() => null);
      if (verified) return verified;
    }
    return null; // Use the Connector's factory dashboard.
  }

  return {
    async snapshot() { return snapshot(await state().catch(() => empty)); },
    activate(source) {
      return serialize(workspace, async () => {
        const current = await state();
        const next = await verifyWebUiPreview(source, verification);
        if (current.active === next.id && next.release.sequence === current.highest) {
          await verifySlot(next.id, current.highest);
          return next.id;
        }
        if (next.release.sequence <= current.highest) throw new Error('Web UI preview would replay an earlier release');
        const lastKnownGood = await snapshot(current);
        await stage(next);
        await writeAtomicJson(statePath, { active: next.id, previous: lastKnownGood?.id ?? null, highest: next.release.sequence });
        return next.id;
      });
    },
    rollback() {
      return serialize(workspace, async () => {
        const current = await state();
        if (!current.previous) throw new Error('No compatible Web UI preview to restore');
        await verifySlot(current.previous, current.highest);
        await writeAtomicJson(statePath, { active: current.previous, previous: null, highest: current.highest });
        return current.previous;
      });
    },
  };
}
