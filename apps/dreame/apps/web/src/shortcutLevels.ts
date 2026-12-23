import type { ExclusionSettings, Route, SavedLivingKitchen } from '../../../packages/api-contracts/index.ts';

export type ShortcutLevels = ExclusionSettings & { sweepPasses?: 1 | 2 };
export const moppingRoutes: readonly Route[] = ['quick', 'standard', 'intensive', 'slow'];

export function shortcutStages(entry: SavedLivingKitchen) {
  return { sweep: entry.mode === 'sweep' || entry.sweepPasses !== undefined, mop: entry.mode === 'mop' };
}

export function shortcutLevels(entry: SavedLivingKitchen, override?: ShortcutLevels): ShortcutLevels {
  const stages = shortcutStages(entry);
  // A moisture override replaces the saved representation, not just one
  // field of it. Water and wetness must never be sent together.
  const moisture =
    override?.wetness !== undefined
      ? { wetness: override.wetness }
      : override?.water !== undefined
        ? { water: override.water }
        : entry.settings?.wetness !== undefined
          ? { wetness: entry.settings.wetness }
          : entry.settings?.water !== undefined
            ? { water: entry.settings.water }
            : {};
  return {
    ...(stages.mop ? moisture : {}),
    ...(entry.sweepPasses !== undefined && stages.mop
      ? { sweepPasses: override?.sweepPasses ?? entry.sweepPasses }
      : {}),
    ...(stages.sweep && (override?.sweepRoute ?? entry.settings?.sweepRoute) !== undefined
      ? { sweepRoute: override?.sweepRoute ?? entry.settings?.sweepRoute }
      : {}),
    suction: stages.sweep ? (override?.suction ?? entry.settings?.suction) : undefined,
    route: stages.mop ? (override?.route ?? entry.settings?.route ?? 'slow') : undefined,
  };
}

// Send only changed, stage-relevant fields. Older bridges can still run the
// saved plan, but must never silently accept an unsupported override.
export function shortcutStartLevels(entry: SavedLivingKitchen, override?: ShortcutLevels): ShortcutLevels {
  const defaults = shortcutLevels(entry);
  const selected = shortcutLevels(entry, override);
  return {
    ...(selected.sweepRoute !== undefined &&
      selected.sweepRoute !== defaults.sweepRoute && { sweepRoute: selected.sweepRoute }),
    ...(selected.suction !== defaults.suction && { suction: selected.suction }),
    ...(selected.route !== defaults.route && { route: selected.route }),
    ...(selected.water !== undefined && selected.water !== defaults.water && { water: selected.water }),
    ...(selected.wetness !== undefined && selected.wetness !== defaults.wetness && { wetness: selected.wetness }),
    ...(selected.sweepPasses !== undefined &&
      selected.sweepPasses !== defaults.sweepPasses && { sweepPasses: selected.sweepPasses }),
  };
}

// Both lists have passed the same decoder, which normalizes field order and
// absent values. A changed definition must not inherit a previous draft.
export function changedShortcutIds(
  before: readonly SavedLivingKitchen[],
  after: readonly SavedLivingKitchen[],
): Set<string> {
  const next = new Map(after.map(entry => [entry.id, JSON.stringify(entry)]));
  return new Set(before.filter(entry => next.get(entry.id) !== JSON.stringify(entry)).map(entry => entry.id));
}
