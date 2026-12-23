import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Shared DEV/build receipt. It never certifies source tests or a release package.
// Only a successful npm ci may create a receipt; changes to installed bytes,
// runtime, manifest or lockfile force restoration, not just version checks.
type Entry = {
  version?: string;
  resolved?: string;
  integrity?: string;
  link?: boolean;
  optional?: boolean;
  os?: string[];
  cpu?: string[];
  libc?: string[];
};
type Packages = Record<string, Entry | undefined>;
const target = process.argv[2];
if (!target) throw new Error('Name the folder whose npm packages are checked.');
const directory = resolve(target);
const manifest = join(directory, 'package.json');
const lock = join(directory, 'package-lock.json');
const modules = join(directory, 'node_modules');
const installed = join(modules, '.package-lock.json');
const stampName = '.homehub-dev-dependencies';
const stamp = join(modules, stampName);
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
// The applications that share this lockfile, by their exact folders.
const workspaces: string[] = read(manifest).workspaces ?? [];
if (!Array.isArray(workspaces) || !workspaces.every(path => /^(?:[a-z0-9-]+\/)*[a-z0-9-]+$/.test(path)))
  throw new Error('Every npm workspace must be named by its exact folder.');
const sources = createHash('sha256').update(
  JSON.stringify(['homehub-npm-v3', process.version, process.platform, process.arch]),
);
for (const file of [manifest, ...workspaces.map(path => join(directory, path, 'package.json')), lock])
  sources.update(readFileSync(file)).update('\0');
const hash = sources.digest('hex');

function allows(list: string[] | undefined, value: string) {
  if (!list?.length) return true;
  return !list.includes('!' + value) && (list.every(item => item.startsWith('!')) || list.includes(value));
}
// Node types its own report as a plain object.
const glibcVersion = (report: object) =>
  (report as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
const libc = process.platform === 'linux' ? (glibcVersion(process.report.getReport()) ? 'glibc' : 'musl') : '';
function matches() {
  const expected: Packages | undefined = read(lock).packages;
  const actual: Packages | undefined = read(installed).packages;
  if (!expected || !actual) return false;
  for (const [path, entry] of Object.entries(expected)) {
    if (!path || !entry) continue;
    // Optional transitive packages may belong exclusively to another platform's
    // binding (e.g. the WASM fallback). A matching native binding must exist.
    const platformSpecific = entry.os || entry.cpu || entry.libc;
    const applicable =
      allows(entry.os, process.platform) && allows(entry.cpu, process.arch) && allows(entry.libc, libc);
    const present = actual[path];
    if (entry.optional && !present && (!platformSpecific || !applicable)) continue;
    if (entry.link) {
      // npm links each application into node_modules. In a copied checkout the
      // link still leads to the original one, so it has to be made again.
      if (!entry.resolved || !workspaces.includes(entry.resolved) || !present?.link) return false;
      if (realpathSync(join(directory, path)) !== realpathSync(join(directory, entry.resolved))) return false;
      continue;
    }
    const file = join(directory, path, 'package.json');
    if (
      !present ||
      present.integrity !== entry.integrity ||
      present.version !== entry.version ||
      present.resolved !== entry.resolved ||
      read(file).version !== entry.version
    )
      return false;
  }
  return Object.keys(actual).every(path => Object.hasOwn(expected, path));
}

function isDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
    throw new Error('Refusing linked or invalid node_modules: ' + path);
  return Boolean(stat);
}

function treeDigest() {
  const entries: Packages = read(lock).packages;
  const digest = createHash('sha256');
  const record = (...fields: unknown[]) => digest.update(JSON.stringify(fields) + '\n');
  function visit(folder: string, tree: string, owner: string, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      // Vite's own generated dependency/config caches are not installed packages.
      if (!prefix && [stampName, '.vite', '.vite-temp'].includes(name)) continue;
      const path = join(folder, name);
      const key = prefix + name;
      const stat = lstatSync(path);
      const linked = owner ? undefined : entries['node_modules/' + key];
      if (stat.isSymbolicLink() && linked?.link) {
        // matches() has checked where it leads.
        record(key, 'workspace', linked.resolved);
      } else if (stat.isSymbolicLink()) {
        // Unix npm creates relative executable links in .bin; no arbitrary
        // linked package directory or external target may enter this receipt.
        const target = readlinkSync(path);
        const destination = relative(tree, resolve(dirname(path), target));
        if (
          !key.startsWith('.bin/') ||
          isAbsolute(target) ||
          isAbsolute(destination) ||
          destination === '..' ||
          destination.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) ||
          !destination
        ) {
          throw new Error('Refusing linked npm dependency: ' + owner + key);
        }
        record(owner + key, 'link', target);
      } else if (stat.isDirectory()) {
        record(owner + key, 'dir');
        visit(path, tree, owner, key + '/');
      } else if (stat.isFile()) {
        record(owner + key, 'file', createHash('sha256').update(readFileSync(path)).digest('hex'));
      } else throw new Error('Unsupported npm dependency entry: ' + owner + key);
    }
  }
  visit(modules, modules, '');
  // A package left in an application's own folder would win over the shared one.
  for (const path of workspaces) {
    const tree = join(directory, path, 'node_modules');
    if (isDirectory(tree)) visit(tree, tree, path + '/node_modules/');
  }
  return digest.digest('hex');
}

// A linked node_modules is an unsafe restoration target, not a cache miss.
for (const path of ['', ...workspaces]) isDirectory(join(directory, path, 'node_modules'));
const stampStat = lstatSync(stamp, { throwIfNoEntry: false });
if (stampStat && (!stampStat.isFile() || stampStat.isSymbolicLink()))
  throw new Error('Refusing linked or invalid npm receipt: ' + stamp);
if (process.argv[3] === '--stamp') {
  if (!matches()) throw new Error('Installed packages do not match the npm lockfile.');
  const value = JSON.stringify({ hash, tree: treeDigest() }) + '\n';
  const temporary = stamp + '.new';
  try {
    writeFileSync(temporary, value, { flag: 'wx' });
    renameSync(temporary, stamp);
  } finally {
    // The only writer holds the workspace lease.
    rmSync(temporary, { force: true });
  }
} else if (stampStat) {
  try {
    const receipt = read(stamp);
    if (receipt.hash === hash && matches() && receipt.tree === treeDigest()) console.log(hash);
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    if (!missing && !(error instanceof SyntaxError)) throw error;
  }
}
