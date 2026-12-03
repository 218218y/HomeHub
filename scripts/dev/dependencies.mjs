import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const directory = process.argv[2];
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const manifest = join(directory, 'package.json');
const lock = join(directory, 'package-lock.json');
const installed = join(directory, 'node_modules', '.package-lock.json');
const stamp = join(dirname(installed), '.homehub-dev-dependencies');
const hash = createHash('sha256').update(JSON.stringify([process.version, process.platform, process.arch]))
  .update(readFileSync(manifest)).update(readFileSync(lock)).digest('hex');
function matches() {
  try {
    if (!lstatSync(dirname(installed)).isDirectory()) return false;
    const expected = read(lock).packages;
    const actual = read(installed).packages;
    for (const [path, entry] of Object.entries(expected)) {
      if (!path) continue;
      if (entry.optional && !actual[path]) {
        const platformSpecific = entry.os && entry.cpu;
        if (!platformSpecific || !entry.os.includes(process.platform) || !entry.cpu.includes(process.arch) || entry.libc) continue;
        return false;
      }
      const file = join(directory, path, 'package.json');
      if (actual[path]?.integrity !== entry.integrity || read(file).version !== entry.version) return false;
    }
    return Object.keys(actual).every(path => Object.hasOwn(expected, path));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}
if (process.argv[3] === '--stamp') {
  if (!matches()) throw new Error('Installed packages do not match the npm lockfile.');
  writeFileSync(stamp, hash + '\n', { flag: 'wx' });
} else {
  try {
    if (readFileSync(stamp, 'utf8').trim() === hash && matches()) console.log(hash);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
