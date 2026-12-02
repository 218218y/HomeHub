import { stat } from 'node:fs/promises';
import { config, executable, runTool, verifyBuild } from './device-tool.mjs';

let sourceCatalog;
let sourceRevision;
let retryInventoryAt = 0;
const emptySources = new Map();

export async function cameraInventory() {
  const [binary, settings] = await Promise.all([executable, config].map(path => stat(path, { bigint: true }).catch(() => null)));
  if (!binary?.isFile()) return { sources: emptySources, executable: false, issue: 'missingExecutable' };
  if (!settings?.isFile()) return { sources: emptySources, executable: null, issue: 'missingConfiguration' };
  const { verified, stamp } = await verifyBuild();
  if (!verified) return { sources: emptySources, executable: true, issue: 'unverifiedBuild' };
  const revision = [stamp, settings.dev, settings.ino, settings.size, settings.mtimeNs, settings.ctimeNs].join(':');
  if (sourceRevision !== revision || retryInventoryAt && retryInventoryAt <= Date.now()) {
    sourceRevision = revision;
    retryInventoryAt = 0;
    sourceCatalog = runTool({}, 'inventory', {}, AbortSignal.timeout(4000))
      .then(bytes => {
        const inventory = JSON.parse(bytes);
        if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error('Invalid inventory');
        return { sources: new Map(Object.entries(inventory)), executable: true };
      })
      .catch(error => {
        if (sourceRevision === revision) retryInventoryAt = Date.now() + 5000;
        const profile = error.message === 'profileUnavailable';
        return { sources: emptySources, executable: profile ? true : null, issue: profile
          ? 'invalidConfiguration' : 'inventoryUnavailable' };
      });
  }
  return sourceCatalog;
}

export async function configuredCameras() { return (await cameraInventory()).sources; }
