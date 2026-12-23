// @ts-check
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { codeDir, data, generation, safeId } from './paths.mjs';
import { legacySource, recoverShortcuts, shortcutFiles } from './data.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { event } from './events.mjs';
import { state } from './state.mts';
import { rejected } from './operation-coordinator.mts';

async function shortcutSources() {
  const directory = join(data, 'apps', 'dreame');
  const generations = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const current = (await state('dreame'))?.active.generation;
  const sources = generations
    .filter(entry => entry.isDirectory() && safeId(entry.name))
    .map(entry => ({ id: entry.name, directory: join(directory, entry.name) }));
  const [legacy] = await legacySource('dreame');
  if (legacy) sources.push({ id: 'legacy', directory: legacy });
  return (
    await Promise.all(
      sources.map(async source => ({
        ...source,
        files: await shortcutFiles(source.directory),
        active: source.id === current,
      })),
    )
  ).filter(source => source.files.length);
}

/**
 * @param {string | undefined} sourceId
 * @param {<T>(ids: readonly ['dreame'], action: 'shortcuts', task: () => Promise<T>) => Promise<T>} runMaintenance
 * @param {ReturnType<typeof import('./lifecycle.mts').createLifecycle>['transition']} transition
 */
export async function dreameShortcuts(sourceId, runMaintenance, transition) {
  return runMaintenance(['dreame'], 'shortcuts', async () => {
    const sources = await shortcutSources();
    if (!sourceId) return sources.map(({ id, active, files }) => ({ id, active, files: files.length }));
    const source = sources.find(item => item.id === sourceId && !item.active);
    const current = await state('dreame');
    if (!source || !current) throw rejected('Select an older Dreame generation containing shortcuts');
    const verified = await verifyRelease(codeDir('dreame', current.active.buildId), 'dreame');
    let recovered = 0;
    const { restartPending } = await transition(
      'dreame',
      current,
      { ...current.active, generation: crypto.randomUUID().replaceAll('-', '') },
      verified,
      generation('dreame', current.active.generation),
      {
        prepare: async target => {
          recovered = await recoverShortcuts(source.directory, target, source.files);
          if (!recovered) throw rejected('The current generation already contains every map in the selected source');
        },
      },
    );
    await event('dreame', 'shortcuts', 'recovered');
    return { recovered, ...(restartPending && { restartPending }) };
  });
}
