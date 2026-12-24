import { stat } from 'node:fs/promises';
import type { ConfiguredSource } from './camera-addresses.mts';
import { config, executable, runTool, verifyBuild } from './device-tool.mts';
import { dataDirectory } from './runtime-paths.mts';

// A lens as the native program reports it. The optional fields depend on the model.
export interface InventorySource extends ConfiguredSource {
  xiaomiAccount?: string;
  xiaomiRecord?: string;
  label?: string;
  connect?: string | undefined;
  direct?: boolean;
  recordings?: boolean;
  move?: boolean;
  power?: boolean;
  talk?: boolean;
  sharedPeer?: boolean;
  missing?: boolean;
  unprojected?: boolean;
}
// A lens after targetFor, with the physical camera it belongs to.
export interface CameraTarget extends InventorySource {
  group: string;
  direct: boolean;
}
export interface Inventory {
  sources: Map<string, InventorySource>;
  executable: boolean | null;
  revision?: string;
  issue?: string;
}

let sourceCatalog: Promise<Inventory> | undefined;
let sourceRevision: string | undefined;
let resolvedCatalog: { revision: string; catalog: Inventory } | undefined;
let retryInventoryAt = 0;
const emptySources: Inventory['sources'] = new Map();

export async function cameraInventory({ cachedOnly = false } = {}): Promise<Inventory> {
  const [binary, settings, vault] = await Promise.all(
    [executable, config, new URL('camera-xiaomi.dpapi', dataDirectory)].map(path =>
      stat(path, { bigint: true }).catch(() => null),
    ),
  );
  if (!binary?.isFile()) return { sources: emptySources, executable: false, issue: 'missingExecutable' };
  if (!settings?.isFile() && !vault?.isFile())
    return { sources: emptySources, executable: null, issue: 'missingConfiguration' };
  const { verified, stamp } = await verifyBuild();
  if (!verified) return { sources: emptySources, executable: true, issue: 'unverifiedBuild' };
  const revision = [
    stamp,
    ...[settings, vault].flatMap(file =>
      file ? [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String) : ['missing'],
    ),
  ].join(':');
  if (cachedOnly)
    return resolvedCatalog?.revision === revision
      ? resolvedCatalog.catalog
      : { sources: emptySources, executable: true, issue: 'inventoryUnavailable' };
  if (sourceRevision !== revision || (retryInventoryAt && retryInventoryAt <= Date.now())) {
    sourceRevision = revision;
    retryInventoryAt = 0;
    sourceCatalog = runTool({}, 'inventory', {}, AbortSignal.timeout(4000))
      .then(bytes => {
        const inventory = JSON.parse(bytes.toString());
        if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory))
          throw new Error('Invalid inventory');
        const catalog: Inventory = { sources: new Map(Object.entries(inventory)), executable: true, revision };
        if (sourceRevision === revision) resolvedCatalog = { revision, catalog };
        return catalog;
      })
      .catch(error => {
        if (sourceRevision === revision) retryInventoryAt = Date.now() + 5000;
        const profile = error.message === 'profileUnavailable';
        return {
          sources: emptySources,
          executable: profile ? true : null,
          issue: profile ? 'invalidConfiguration' : 'inventoryUnavailable',
        };
      });
  }
  return sourceCatalog!;
}
