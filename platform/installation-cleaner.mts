import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanInstallation } from './install-cleanup.mts';
import { sha256 } from './integrity.mjs';
import { withNativeLock } from './native-lock.mts';
import type { OperationCoordinator } from './operation-coordinator.mts';
import { codeDir, exists, install } from './paths.mjs';
import type { ComponentId, Registry } from './runtime-contract.mts';
import { state } from './state.mts';

export interface InstallationCleanerServices {
  registry: Registry;
  components: readonly ComponentId[];
  platformBuildId: string;
  coordinator: Pick<OperationCoordinator, 'closing' | 'canReconcile' | 'run'>;
  /** Recovery decides between the versions that an unfinished operation names. */
  recovering(id: ComponentId): Promise<boolean>;
}

const errorCode = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined);
const refused = (error: unknown) => error instanceof Error && 'expose' in error && error.expose === true;

/** Which installed versions this computer still needs, and how each folder is reserved while it is cleaned. */
export function installationCleaner(services: InstallationCleanerServices) {
  const { registry, components, platformBuildId, coordinator, recovering } = services;

  async function selectedVersions(id: ComponentId) {
    if (await recovering(id)) return null;
    const current = await state(id);
    return current && new Set([current.active.buildId, ...(current.previous ? [current.previous.buildId] : [])]);
  }

  return (failed: (error: unknown) => void) =>
    cleanInstallation({
      install,
      components,
      closing: () => coordinator.closing,
      failed,
      async platformSelection() {
        const active = (await fs.readFile(join(install, 'platform.active'), 'utf8')).trim();
        return active === platformBuildId && !(await exists(join(install, 'platform.transaction')))
          ? new Set([active])
          : null;
      },
      platformLock: task =>
        withNativeLock(
          '--platform-lock',
          {
            busy: { message: 'A HomeHub installation is in progress.', code: 'EBUSY' },
            unavailable: { message: 'The installation lock is unavailable.', code: 'UNKNOWN' },
          },
          task,
        ).then(
          () => true,
          error => {
            if (errorCode(error) !== 'EBUSY') throw error;
            return false;
          },
        ),
      componentSelection: selectedVersions,
      async componentLock(id, task) {
        const deadline = performance.now() + 10_000;
        while (!coordinator.canReconcile(id)) {
          if (coordinator.closing || performance.now() >= deadline) return false;
          await delay(50);
        }
        return coordinator.run([id], 'reconcile', task).then(
          () => true,
          error => {
            if (!refused(error)) throw error;
            return false; // Another operation took the component first.
          },
        );
      },
      async engineSelection() {
        const versions = await selectedVersions('camera');
        const digests = [...(versions ?? [])].map(build =>
          sha256(join(codeDir('camera', build), registry.go2rtc.entry)),
        );
        return versions && new Set(await Promise.all(digests));
      },
    });
}
