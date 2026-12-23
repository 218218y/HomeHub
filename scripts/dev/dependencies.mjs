import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Shared DEV/build receipt. It never certifies source tests or a release package.
// Only a successful npm ci may create a receipt; changes to installed bytes,
// runtime, manifest or lockfile force restoration, not just version checks.
const directory = resolve(process.argv[2]);
const manifest = join(directory, 'package.json');
const lock = join(directory, 'package-lock.json');
const modules = join(directory, 'node_modules');
const installed = join(modules, '.package-lock.json');
const stampName = '.homehub-dev-dependencies';
const stamp = join(modules, stampName);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = createHash('sha256')
  .update(JSON.stringify(['homehub-npm-v2', process.version, process.platform, process.arch]))
  .update(readFileSync(manifest))
  .update('\0')
  .update(readFileSync(lock))
  .digest('hex');

function allows(list, value) {
  if (!list?.length) return true;
  return !list.includes('!' + value) && (list.every(item => item.startsWith('!')) || list.includes(value));
}
const libc =
  process.platform === 'linux' ? (process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl') : '';
function matches() {
  const expected = read(lock).packages;
  const actual = read(installed).packages;
  if (!expected || !actual) return false;
  for (const [path, entry] of Object.entries(expected)) {
    if (!path) continue;
    // Optional transitive packages may belong exclusively to another platform's
    // binding (e.g. the WASM fallback). A matching native binding must exist.
    const platformSpecific = entry.os || entry.cpu || entry.libc;
    const applicable =
      allows(entry.os, process.platform) && allows(entry.cpu, process.arch) && allows(entry.libc, libc);
    if (entry.optional && !actual[path] && (!platformSpecific || !applicable)) continue;
    const file = join(directory, path, 'package.json');
    if (
      !actual[path] ||
      actual[path].integrity !== entry.integrity ||
      actual[path].version !== entry.version ||
      actual[path].resolved !== entry.resolved ||
      read(file).version !== entry.version
    )
      return false;
  }
  return Object.keys(actual).every(path => Object.hasOwn(expected, path));
}

function treeDigest() {
  const digest = createHash('sha256');
  function visit(folder, prefix = '') {
    for (const name of readdirSync(folder).sort()) {
      // Vite's own generated dependency/config caches are not installed packages.
      if (!prefix && [stampName, '.vite', '.vite-temp'].includes(name)) continue;
      const path = join(folder, name);
      const key = prefix + name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        // Unix npm creates relative executable links in .bin; no arbitrary
        // linked package directory or external target may enter this receipt.
        const target = readlinkSync(path);
        const destination = relative(modules, resolve(dirname(path), target));
        if (
          !key.startsWith('.bin/') ||
          isAbsolute(target) ||
          isAbsolute(destination) ||
          destination === '..' ||
          destination.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) ||
          !destination
        ) {
          throw new Error('Refusing linked npm dependency: ' + key);
        }
        digest.update(JSON.stringify([key, 'link', target]) + '\n');
      } else if (stat.isDirectory()) {
        digest.update(JSON.stringify([key, 'dir']) + '\n');
        visit(path, key + '/');
      } else if (stat.isFile()) {
        digest.update(
          JSON.stringify([key, 'file', createHash('sha256').update(readFileSync(path)).digest('hex')]) + '\n',
        );
      } else throw new Error('Unsupported npm dependency entry: ' + key);
    }
  }
  visit(modules);
  return digest.digest('hex');
}

// A linked node_modules is an unsafe restoration target, not a cache miss.
const moduleStat = lstatSync(modules, { throwIfNoEntry: false });
if (moduleStat && (!moduleStat.isDirectory() || moduleStat.isSymbolicLink()))
  throw new Error('Refusing linked or invalid node_modules: ' + modules);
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
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}
