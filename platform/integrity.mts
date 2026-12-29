import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { write } from './paths.mts';
import { isReleaseIdentity } from './release-contract.mts';
import { storageSegment, uniqueStorageName } from './storage-paths.mts';
import { isRecord } from './record.mts';
import type { ReleaseIdentity } from './release-contract.mts';

export async function sha256(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function metadataNames(manifest: string) {
  if (!storageSegment(manifest)) throw new Error('Invalid manifest path');
  return manifest === 'release.json' ? [manifest, 'release.json.p7s'] : [manifest];
}

// All consumers see the same Windows-portable file tree. Do not follow links,
// including the tree root; do not silently normalize a conflicting filename.
export async function fileList(root: string, manifest?: string) {
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid package directory');
  const metadata = manifest === undefined ? [] : metadataNames(manifest);
  const results: string[] = [];
  async function walk(path: string, prefix: string) {
    const names: Set<string> = new Set();
    for (const file of await fs.readdir(path, { withFileTypes: true })) {
      if (!storageSegment(file.name) || file.isSymbolicLink()) throw new Error('Package contains an unsupported file');
      uniqueStorageName(names, file.name);
      if (!prefix) {
        const reserved = metadata.find(name => name.toUpperCase() === file.name.toUpperCase());
        if (reserved && (file.name !== reserved || !file.isFile())) throw new Error('Invalid manifest path');
      }
      const full = join(path, file.name);
      const name = prefix ? prefix + '/' + file.name : file.name;
      if (file.isDirectory()) await walk(full, name);
      else if (file.isFile()) results.push(name);
      else throw new Error('Package contains an unsupported file');
    }
  }
  await walk(root, '');
  return results.sort();
}

async function payloadFiles(root: string, manifest: string) {
  const metadata = metadataNames(manifest);
  return (await fileList(root, manifest)).filter(name => !metadata.includes(name));
}

export async function seal(root: string, record: object, manifest: string = 'release.json') {
  // Use a dictionary with no inherited properties: __proto__ is a legal name.
  const files: Record<string, string> = Object.create(null);
  for (const path of await payloadFiles(root, manifest)) files[path] = await sha256(join(root, path));
  const sealed = { ...record, files };
  await write(join(root, manifest), sealed);
  // Staged releases and backups must not be reported as sealed until the
  // published manifest and its payload have survived an independent readback.
  const expected = JSON.stringify(sealed);
  await verify(root, manifest, (value): value is typeof sealed => JSON.stringify(value) === expected);
}

type FileHashes = Record<string, string>;
function validHashes(value: unknown): value is FileHashes {
  return isRecord(value) && Object.values(value).every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
}
const isSealed = (value: unknown): value is { files: FileHashes } => isRecord(value) && validHashes(value.files);

/** `check` receives the parsed manifest before any of it is trusted, and says what it is. */
export async function verify<T>(
  root: string,
  manifest: string,
  check: (record: unknown) => record is T,
  verifyPublisher?: (path: string, sha256: string) => unknown,
): Promise<T & { files: FileHashes }> {
  metadataNames(manifest);
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Invalid package directory');
  const path = join(root, manifest);
  if (!(await fs.lstat(path)).isFile()) throw new Error('Invalid manifest path');
  // Parse the exact bytes that were authenticated, including unsigned development
  // manifests. Preserve support for the existing UTF-8 BOM convention.
  const bytes = await fs.readFile(path);
  if (verifyPublisher) await verifyPublisher(path, createHash('sha256').update(bytes).digest('hex'));
  const record: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!check(record) || !isSealed(record)) throw new Error('Invalid manifest');
  const list = await payloadFiles(root, manifest);
  if (list.length !== Object.keys(record.files).length) throw new Error('Manifest file count mismatch');
  for (const file of list) {
    if (!Object.hasOwn(record.files, file) || (await sha256(join(root, file))) !== record.files[file]) {
      throw new Error('Package SHA256 verification failed');
    }
  }
  return record;
}

export function release(root: string, id: string, verifyPublisher?: (path: string, sha256: string) => unknown) {
  return verify(
    root,
    'release.json',
    (record): record is ReleaseIdentity => isRecord(record) && record.id === id && isReleaseIdentity(record),
    verifyPublisher,
  );
}
