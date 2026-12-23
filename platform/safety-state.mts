import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { snapshotData } from './data.mjs';
import { write } from './paths.mjs';
import type { ComponentId } from './runtime-contract.mts';

// Records of what was already sent to a physical device, or of what a device may
// still be doing because of it. They describe the device and not the generation
// that happens to hold them, so an older generation or a backup is never the
// authority for them while the active generation can still be read.
//
// camera-address-recovery.json is deliberately not listed: it describes an
// unfinished rewrite of go2rtc.yaml and camera-addresses.json, so it is only
// meaningful together with those files and always travels with them.
const owned: Partial<Record<ComponentId, readonly string[]>> = {
  camera: ['camera-power-state.json', 'camera-power-unverified.json'],
  dreame: ['command-receipts', 'voice-attempts'],
};

export const safetyStateNames = (id: ComponentId): readonly string[] => owned[id] ?? [];

type Source =
  // The component is running from this generation now.
  | { active: string; mayBeUnreadable: boolean }
  // Data is being restored onto an installation that has no generation of its own.
  | { active: null };

/**
 * Settles the safety state of an unpublished candidate. The component must be stopped.
 * `unknown` means nothing on this computer could say what the devices were last told.
 */
export async function carrySafetyState(id: ComponentId, target: string, source: Source): Promise<'known' | 'unknown'> {
  const names = safetyStateNames(id);
  if (!names.length) return 'known';
  if (source.active !== null) {
    const stage = join(target, '.safety-' + crypto.randomUUID().replaceAll('-', ''));
    try {
      let copied = false;
      try {
        await snapshotData({ persistent: names }, source.active, stage);
        copied = true;
      } catch (error) {
        if (!source.mayBeUnreadable) throw error;
      }
      if (copied) {
        for (const name of names) {
          // Absence is carried too: a record the device has since settled must not return.
          await fs.rm(join(target, name), { recursive: true, force: true });
          const entry = await fs.lstat(join(stage, name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (entry) await fs.rename(join(stage, name), join(target, name));
        }
        return 'known';
      }
    } finally {
      await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }
  // Whatever the restored data says, a command may have been sent after it was written.
  if (id === 'camera') {
    // A restored ON or OFF is not evidence. Camera treats every camera as unverified
    // until it has read that camera back, and lists the ones it has read here. The
    // journal keeps its old format, so an older Camera version can still use it.
    await write(join(target, 'camera-power-state.json'), {});
    await write(join(target, 'camera-power-unverified.json'), { observed: [] });
  } else if (id === 'dreame') {
    await fs.mkdir(join(target, voiceFolder), { recursive: true });
    await write(join(target, voiceFolder, historyMark), { since: Date.now() });
    await setAsideUnfinishedExclusions(join(target, 'command-receipts'));
  }
  return 'unknown';
}

const voiceFolder = 'voice-attempts';
const historyMark = 'history-unknown.json';
const deviceFile = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

async function json(path: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

async function names(directory: string): Promise<string[]> {
  return fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
}

// The engine finishes an interrupted exclusion run by itself once it reconnects:
// it may rewrite the robot's no-go zones and turn room settings back on. A record
// from a backup must not start that. Held and coordinated runs already wait for a
// person or the coordinator, and an unreadable record is refused by the engine.
async function setAsideUnfinishedExclusions(receipts: string) {
  const runs = join(receipts, 'exclusion-runs');
  for (const name of await names(runs)) {
    if (!deviceFile.test(name)) continue;
    const record = await json(join(runs, name));
    if (
      typeof record !== 'object' ||
      record === null ||
      !('phase' in record) ||
      typeof record.phase !== 'string' ||
      record.phase === 'held' ||
      ('coordinated' in record && record.coordinated !== null)
    )
      continue;
    const review = join(receipts, 'unreconciled-exclusion-runs');
    await fs.mkdir(review, { recursive: true });
    await fs.rename(join(runs, name), join(review, name));
  }
}

// Mirrors UNRESOLVED_MS in the engine's voice/attempts.rs.
const voiceWindow = 600_000;

/** Whether a voice pack request in this data may still be running on a vacuum. */
export async function voicePackRequestOpen(directory: string, now = Date.now()): Promise<boolean> {
  const folder = join(directory, voiceFolder);
  for (const name of await names(folder)) {
    if (name !== historyMark && !deviceFile.test(name)) continue;
    const record = await json(join(folder, name));
    if (typeof record !== 'object' || record === null) return true;
    if ('delivery' in record && (record.delivery === 'verified' || record.delivery === 'rejected')) continue;
    const at =
      name === historyMark
        ? 'since' in record
          ? record.since
          : undefined
        : 'issued' in record
          ? record.issued
          : undefined;
    // A time in the future means the clock moved; that proves nothing either.
    if (typeof at !== 'number' || at > now || now - at < voiceWindow) return true;
  }
  return false;
}
