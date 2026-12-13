import type { Level, Route, SavedLivingKitchen } from '../../../packages/api-contracts/index.ts';

export type ShortcutLevels = { suction?: Level; route?: Route };
export const moppingRoutes: readonly Route[] = ['quick', 'standard', 'intensive', 'slow'];

export function shortcutStages(entry: SavedLivingKitchen) {
  return { sweep: entry.mode === 'sweep' || entry.sweepPasses !== undefined, mop: entry.mode === 'mop' };
}

export function shortcutLevels(entry: SavedLivingKitchen, override?: ShortcutLevels): ShortcutLevels {
  const stages = shortcutStages(entry);
  return {
    suction: stages.sweep ? override?.suction ?? entry.settings?.suction : undefined,
    route: stages.mop ? override?.route ?? entry.settings?.route ?? 'slow' : undefined,
  };
}

// Send only changed, stage-relevant fields. Older bridges can still run the
// saved plan, but must never silently accept an unsupported override.
export function shortcutStartLevels(entry: SavedLivingKitchen, override?: ShortcutLevels): ShortcutLevels {
  const defaults = shortcutLevels(entry);
  const selected = shortcutLevels(entry, override);
  return {
    ...(selected.suction !== defaults.suction && { suction: selected.suction }),
    ...(selected.route !== defaults.route && { route: selected.route }),
  };
}
