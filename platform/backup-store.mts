import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { codeDir, data, exists, generation, install, optional, runtime, safeId, write } from './paths.mts';
import { withNativeLock } from './native-lock.mts';
import { seal } from './integrity.mts';
import { trustedRelease as verifyRelease } from './release-trust.mts';
import { snapshotData } from './data.mts';
import { withoutDreameToken } from './dreame-data.mts';
import { readGatewayConfiguration } from './gateway-listeners.mts';
import { backupPolicy, pruneAutomatic } from './backup-policy.mts';
import { metadata, state } from './state.mts';
import { event } from './events.mts';
import { exportBackup, importBackup } from './backup-export.mts';
import { releaseDataSchema, requireDataSchema, requireGeneration } from './data-schema.mts';
import { validatorFor } from './data-migrations.mts';
import { retryFileAccess } from './atomic-json.mts';
import { isBackupManifest } from './backup-contract.mts';
import { prepareTransferData, transferComponents } from './transfer-data.mts';
import { componentSpec, isComponentId } from './runtime-contract.mts';
import type { ComponentId, Registry } from './runtime-contract.mts';
import type { ComponentState, VersionPointer } from './component-state.mts';

export type Installed = { name: ComponentId; current: ComponentState };
type RecoverySource = VersionPointer & { id: ComponentId; original: 'retainedInPlace' | 'unverifiedPath' | 'missing' };
type RecoveryCopy = {
  id: string;
  backupId: string;
  kind: 'unverifiedOriginal';
  createdAt: string;
  components: RecoverySource[];
};
export interface BackupTools {
  create: typeof writeBackup;
  preserveForRecovery: typeof preserveForRecovery;
  prune(keep: number): Promise<string[]>;
  export(id: string, destination: string, secret: Buffer): Promise<unknown>;
  import(archive: string, secret: Buffer, transfer?: boolean): Promise<unknown>;
}

function validRecoveryCopy(record: unknown): record is RecoveryCopy {
  if (!record || typeof record !== 'object') return false;
  const value = record as Record<string, unknown>;
  return (
    value.kind === 'unverifiedOriginal' &&
    safeId(value.id) &&
    safeId(value.backupId) &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    Array.isArray(value.components) &&
    value.components.every(
      item =>
        item &&
        isComponentId(item.id) &&
        safeId(item.buildId) &&
        safeId(item.generation) &&
        ['retainedInPlace', 'unverifiedPath', 'missing'].includes(item.original),
    )
  );
}

export const backupRoot = join(data, 'backups');
export const backupAccount = () => ({ sid: process.env.HOMEHUB_WINDOWS_SID, computer: process.env.COMPUTERNAME });

export function manageBackups<T>(run: (tools: BackupTools) => Promise<T>): Promise<T> {
  return withNativeLock(
    '--backup-lock',
    {
      busy: { message: 'Another backup operation is in progress.', code: 'EBUSY' },
      unavailable: { message: 'Backup storage is unavailable.', code: 'BACKUP_STORAGE_UNAVAILABLE' },
    },
    () =>
      run({
        create: writeBackup,
        preserveForRecovery,
        prune: keep => pruneAutomatic(backupRoot, keep, () => false),
        export: (id, destination, secret) => exportBackup(backupRoot, id, destination, [data, install], secret),
        import: (archive, secret, transfer = false) => importBackup(archive, backupRoot, secret, undefined, transfer),
      }),
  );
}

async function preserveForRecovery(backupId: string, installed: Installed[]) {
  const id = crypto.randomUUID().replaceAll('-', '');
  const directory = join(backupRoot, '.recovery');
  await fs.mkdir(directory, { recursive: true });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid recovery storage.');
  const createdAt = new Date().toISOString();
  const components = await Promise.all(
    installed.map(async ({ name, current }) => {
      const active = current.active;
      const original = await fs.lstat(generation(name, active.generation)).then(
        entry => (entry.isDirectory() ? 'retainedInPlace' : 'unverifiedPath'),
        error => (error.code === 'ENOENT' ? 'missing' : 'unverifiedPath'),
      );
      return { id: name, ...active, original };
    }),
  );
  await write(join(directory, id + '.json'), {
    id,
    format: 1,
    createdAt,
    backupId,
    kind: 'unverifiedOriginal',
    components,
  });
  return { id, createdAt };
}

export async function recoveryCopies() {
  const directory = join(backupRoot, '.recovery');
  if (!(await exists(directory))) return [];
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Invalid recovery storage.');
  const records = await fs.readdir(directory, { withFileTypes: true });
  return (
    await Promise.all(
      records
        .filter(entry => entry.isFile() && /^[a-f0-9]{32}\.json$/.test(entry.name))
        .map(entry => optional(join(directory, entry.name), null)),
    )
  )
    .filter(validRecoveryCopy)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function listBackups() {
  if (!(await exists(backupRoot))) return [];
  const dirs = await fs.readdir(backupRoot);
  const found = [];
  for (const name of dirs.filter(safeId)) {
    const manifest: unknown = await fs
      .readFile(join(backupRoot, name, 'backup.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (isBackupManifest(manifest, name) && (manifest.format !== 3 || manifest.credentialState === 'local')) {
      found.push({
        id: name,
        createdAt: manifest.createdAt,
        apps: manifest.apps.map(item => item.id),
        portable: manifest.format === 2,
        automatic: manifest.automatic === true,
        ...(manifest.format === 3 && { transfer: true }),
      });
    }
  }
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}
async function writeBackup(
  registry: Registry,
  targets: readonly ComponentId[],
  portable = false,
  automatic = false,
  transfer = false,
) {
  if (transfer && (portable || automatic || targets.some(id => !transferComponents.includes(id))))
    throw new Error('Invalid device transfer targets');
  const id = crypto.randomUUID().replaceAll('-', '');
  const stage = join(backupRoot, '.backup-' + id);
  await fs.mkdir(stage, { recursive: true });
  const apps = [];
  let published = false;
  try {
    for (const app of targets) {
      const current = await state(app);
      if (!current) continue;
      const installed = codeDir(app, current.active.buildId);
      const info = await metadata(installed);
      const source = generation(app, current.active.generation);
      await requireGeneration(source, info).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      const layout = requireDataSchema(componentSpec(registry, app), info);
      await snapshotData(
        app === 'dreame' ? withoutDreameToken(layout) : layout,
        source,
        join(stage, app),
        validatorFor(app, releaseDataSchema(info)),
      );
      if (transfer) {
        try {
          await prepareTransferData(app, join(stage, app));
        } catch (cause) {
          if (cause instanceof Error && 'expose' in cause && cause.expose === true) throw cause;
          throw Object.assign(new Error('Device transfer data could not be prepared for ' + app + '.', { cause }), {
            expose: true,
          });
        }
      }
      apps.push({ id: app, ...info, desired: transfer ? 'stopped' : current.desired });
      if (portable) {
        const location = join(stage, 'releases', app);
        await verifyRelease(installed, app);
        await fs.cp(installed, location, { recursive: true, errorOnExist: true, force: false });
        await verifyRelease(location, app);
      }
    }
    if (!apps.length) throw Object.assign(new Error('No installed components to back up'), { expose: true });
    if (portable) {
      await verifyRelease(runtime, 'platform');
      await fs.cp(runtime, join(stage, 'platform'), { recursive: true, errorOnExist: true, force: false });
      await verifyRelease(join(stage, 'platform'), 'platform');
    }
    const config = join(data, 'homehub.json');
    if (!transfer && (await exists(config)))
      await retryFileAccess(() => fs.copyFile(config, join(stage, 'homehub.json')));
    if (portable) {
      // For reference only: every valid listener of gateways.json (or lan.json), disabled.
      // Keys, certificates and accounts never travel with a backup.
      const listeners = await readGatewayConfiguration(data, Object.values(registry.ports))
        .then(configuration =>
          [...configuration.listeners.values()].flatMap(entry => (entry.settings ? [entry.settings] : [])),
        )
        .catch(() => []);
      const reference = (settings: (typeof listeners)[number]) => ({
        enabled: false,
        previouslyEnabled: true,
        address: settings.address,
        hostname: settings.hostname,
        port: settings.port,
        subnets: settings.subnets,
      });
      const primary =
        listeners.find(settings => settings.id === 'local') ?? (listeners.length === 1 ? listeners[0] : undefined);
      const policy = await optional(join(data, 'backup-policy.json'), null)
        .then(backupPolicy)
        .catch(() => null);
      await write(join(stage, 'system-settings.json'), {
        format: 1,
        lan: primary ? reference(primary) : null,
        gateways: listeners.map(settings => ({
          id: settings.id,
          scope: settings.scope,
          ...reference(settings),
          ...(settings.interfaceName !== undefined && { interfaceName: settings.interfaceName }),
          ...(settings.tlsSource !== undefined && { tlsSource: settings.tlsSource }),
          ...(settings.cloudOrigin !== undefined && { cloudOrigin: settings.cloudOrigin }),
        })),
        automaticBackup: policy && {
          enabled: false,
          previouslyEnabled: true,
          intervalHours: policy.intervalHours,
          keep: policy.keep,
          minimumFreeMiB: policy.minimumFreeMiB,
        },
        reconfigure: ['lanAccounts', 'lanCertificate', 'windowsStartup', 'browserPreferences'],
      });
    }
    const createdAt = new Date().toISOString();
    await seal(
      stage,
      {
        id,
        createdAt,
        ...(!transfer && { account: backupAccount() }),
        apps,
        format: transfer ? 3 : portable ? 2 : 1,
        ...(transfer && { credentialState: 'local' }),
        ...(automatic && { automatic: true }),
      },
      'backup.json',
    );
    await retryFileAccess(() => fs.rename(stage, join(backupRoot, id)));
    published = true;
    await event(
      'system',
      transfer ? 'transfer-create' : automatic ? 'backup-auto' : portable ? 'backup-portable' : 'backup',
      'completed',
    );
    return { id, createdAt, apps: apps.map(item => item.id), portable, ...(transfer && { transfer: true }) };
  } finally {
    if (!published) await fs.rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}
