// The cameras that the pages show: the streams of the engine joined with the account's inventory.
import { createHash } from 'node:crypto';
import { cameraCatalog } from './camera-catalog.mts';
import { cameraInventory } from './device-inventory.mts';
import type { createDeviceService } from './device-service.mts';
import { readEngineStreams } from './engine-client.mts';
import { dataDirectory } from './runtime-paths.mts';

export const cameraId = (name: string) => createHash('sha256').update(name).digest('hex').slice(0, 24);

type Sources = ReturnType<typeof cameraCatalog>;
type Catalog = Awaited<ReturnType<Sources['update']>>;

export function catalogReader(devices: ReturnType<typeof createDeviceService>) {
  const sources = cameraCatalog(dataDirectory, cameraId);
  let catalog: Catalog | undefined;
  let readAt = 0;
  let reading: Promise<Catalog> | undefined;

  async function update() {
    const [streams, inventory] = await Promise.all([readEngineStreams().catch(() => null), cameraInventory()]);
    const identities = inventory.issue ? null : devices.identities(inventory.sources);
    const features = identities ? await devices.capabilities(inventory.sources) : new Map();
    catalog = await sources.update({ streams, identities, features });
    if (!streams && !identities && !catalog.cameras.size) throw new Error('Camera catalogs are unavailable');
    readAt = Date.now();
    return catalog;
  }

  return {
    cached: () => sources.cached(),
    read(force = false): Promise<Catalog> {
      if (reading) return reading;
      if (!force && catalog && Date.now() - readAt < 5000) return Promise.resolve(catalog);
      reading = update().finally(() => {
        reading = undefined;
      });
      return reading;
    },
    /** The accounts changed. A reading that began before the change does not count. */
    async expire() {
      await reading?.catch(() => {});
      readAt = 0;
    },
  };
}
