import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ComponentId } from './runtime-contract.mts';

const version = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const retired = /^\.remove-[a-f0-9]{32}$/;
const unfinished = /^(?:\.(?:stage|repair)-[a-f0-9]{32}|[a-f0-9]{32}\.stage-[a-f0-9]{32})$/;
const replacement = /^([a-f0-9]{32})\.replace-(?:new|old)$/;

// Returns the versions that must stay. Null means that the current selection
// could not be established, so nothing in the directory may be removed.
type Selection = () => Promise<ReadonlySet<string> | null>;
// Runs the task while nobody else can change the directory. False means that it did not run.
type Reservation = (task: () => Promise<void>) => Promise<boolean>;

interface Folder {
  root: string;
  kind: 'versions' | 'engines';
  selected: Selection;
  reserve: Reservation;
}

export interface CleanupServices {
  install: string;
  components: readonly ComponentId[];
  platformSelection: Selection;
  platformLock: Reservation;
  componentSelection(id: ComponentId): ReturnType<Selection>;
  componentLock(id: ComponentId, task: () => Promise<void>): Promise<boolean>;
  engineSelection: Selection;
  closing(): boolean;
  /** A folder whose cleanup failed. A version that a program still uses is only pending. */
  failed(error: unknown): void;
}

export interface CleanupResult {
  removed: number;
  pending: number;
}

function obsolete(kind: Folder['kind'], name: string, selected: ReadonlySet<string>): boolean {
  if (kind === 'engines') return digest.test(name) && !selected.has(name);
  if (version.test(name)) return !selected.has(name);
  // The owner of a stage or repair copy holds the same reservation as the cleanup,
  // so a copy that is still here belongs to an operation that was interrupted.
  if (unfinished.test(name)) return true;
  const build = replacement.exec(name)?.[1];
  return build !== undefined && !selected.has(build);
}

// Links are not directories here, so neither the folder nor an entry can lead elsewhere.
async function directories(root: string): Promise<string[]> {
  const info = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return [];
  if (!info.isDirectory()) throw new Error('Installed versions must be in a regular directory.');
  return (await fs.readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name);
}

// Windows lets a directory be renamed while a program from it is running, but it
// refuses to open the image of a running program for writing.
async function running(directory: string): Promise<boolean> {
  for (const entry of await fs.readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.exe$/i.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    try {
      await (await fs.open(path, 'r+')).close();
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
      // A read-only file reports the same refusal as a denied one.
      try {
        await fs.chmod(path, 0o666);
        await (await fs.open(path, 'r+')).close();
      } catch {
        return true;
      }
    }
  }
  return false;
}

async function cleanFolder({ root, kind, selected, reserve }: Folder, closing: () => boolean): Promise<CleanupResult> {
  const result = { removed: 0, pending: 0 };
  // A single rename takes an old version out of use, so an interrupted deletion
  // never leaves a partial version under a valid build ID.
  async function retire(names: readonly string[]) {
    for (const name of names) {
      if (closing()) return;
      const current = await selected();
      if (!current) {
        result.pending++;
        continue;
      }
      if (!obsolete(kind, name, current)) continue;
      const path = join(root, name);
      try {
        if (await running(path)) result.pending++;
        else await fs.rename(path, join(root, '.remove-' + crypto.randomUUID().replaceAll('-', '')));
      } catch {
        result.pending++;
      }
    }
  }

  const known = await selected();
  const names = known ? (await directories(root)).filter(name => obsolete(kind, name, known)) : [];
  // Short reservations keep the component available while many versions are removed.
  for (let index = 0; index < names.length && !closing(); index += 8) {
    const batch = names.slice(index, index + 8);
    if (!(await reserve(() => retire(batch)))) {
      result.pending += names.length - index;
      break;
    }
  }
  for (const name of (await directories(root)).filter(entry => retired.test(entry))) {
    if (closing()) break;
    try {
      await fs.rm(join(root, name), { recursive: true, maxRetries: 3, retryDelay: 100 });
      result.removed++;
    } catch {
      result.pending++;
    }
  }
  return result;
}

/**
 * Removes versions that an update replaced, including those left by earlier
 * releases of HomeHub. The selected version stays, and for a component also the
 * version that rollback returns to. Data and backups are never touched.
 */
export async function cleanInstallation(services: CleanupServices): Promise<CleanupResult> {
  const { install, components, closing } = services;
  const folders: Folder[] = [
    {
      root: join(install, 'runtime'),
      kind: 'versions',
      selected: services.platformSelection,
      reserve: services.platformLock,
    },
    ...components.map((id): Folder => ({
      root: join(install, 'releases', id),
      kind: 'versions',
      selected: () => services.componentSelection(id),
      reserve: task => services.componentLock(id, task),
    })),
    {
      root: join(install, 'tools', 'go2rtc'),
      kind: 'engines',
      selected: services.engineSelection,
      reserve: task => services.componentLock('camera', task),
    },
  ];
  const total = { removed: 0, pending: 0 };
  for (const folder of folders) {
    if (closing()) break;
    // An unreadable folder or state stops its own cleanup only.
    const { removed, pending } = await cleanFolder(folder, closing).catch((error: unknown) => {
      services.failed(error);
      return { removed: 0, pending: 1 };
    });
    total.removed += removed;
    total.pending += pending;
  }
  return total;
}
