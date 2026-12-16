import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { snapshotData } from './data.mjs';
import { write } from './paths.mjs';
import type { ComponentId } from './runtime-contract.mts';

// Records of what was already sent to a physical device, or of what a device may
// still be doing because of it. They describe the device and not the generation
// that happens to hold them, so an older generation or a backup is never the
// authority for them while the active generation can still be read.
const owned: Partial<Record<ComponentId, readonly string[]>> = {
  camera: ['camera-power-state.json'],
  dreame: ['command-receipts', 'voice-attempts'],
};

export const safetyStateNames = (id: ComponentId): readonly string[] => owned[id] ?? [];

type Source =
  // The component is running from this generation now.
  | { active: string; mayBeUnreadable: boolean }
  // Data is being restored onto an installation that has no generation of its own.
  | { active: null };

/** Settles the safety state of an unpublished candidate. The component must be stopped. */
export async function carrySafetyState(id: ComponentId, target: string, source: Source): Promise<void> {
  const names = safetyStateNames(id);
  if (!names.length) return;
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
        return;
      }
    } finally { await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }); }
  }
  if (id !== 'dreame') return;
  // Whatever the restored data says, a request may have been sent after it was
  // written. The engine holds new voice installs for a full download window.
  await fs.mkdir(join(target, 'voice-attempts'), { recursive: true });
  await write(join(target, 'voice-attempts', 'history-unknown.json'), { since: Date.now() });
}
