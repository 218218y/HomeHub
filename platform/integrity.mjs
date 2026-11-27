import { createHash } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { read, safeId, write } from './paths.mjs';

export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function fileList(root, path = root) {
  const results = [];
  for (const file of await fs.readdir(path, { withFileTypes: true })) {
    const full = join(path, file.name);
    if (file.name.includes(':') || file.isSymbolicLink()) throw new Error('Package contains an unsupported file');
    if (file.isDirectory()) results.push(...await fileList(root, full));
    else if (file.isFile()) results.push(relative(root, full).split(sep).join('/'));
    else throw new Error('Package contains an unsupported file');
  }
  return results.sort();
}
export async function seal(root, record, manifest = 'release.json') {
  const files = {};
  for (const path of await fileList(root)) {
    if (path !== manifest && !(manifest === 'release.json' && path === 'release.json.p7s')) {
      files[path] = await sha256(join(root, path));
    }
  }
  await write(join(root, manifest), { ...record, files });
}
export async function verify(root, manifest, check, verifyPublisher) {
  if (!(await fs.lstat(root)).isDirectory() || !(await fs.lstat(join(root, manifest))).isFile()) {
    throw new Error('Invalid manifest path');
  }
  const path = join(root, manifest);
  let record;
  if (verifyPublisher) {
    const bytes = await fs.readFile(path);
    const digest = createHash('sha256').update(bytes).digest('hex');
    await verifyPublisher(path, digest);
    record = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } else record = await read(path);
  if (!check(record) || !record.files || typeof record.files !== 'object') throw new Error('Invalid manifest');
  const list = (await fileList(root)).filter(name => name !== manifest &&
    !(manifest === 'release.json' && name === 'release.json.p7s'));
  if (manifest === 'release.json') {
    const signature = await fs.lstat(join(root, 'release.json.p7s')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (signature && !signature.isFile()) throw new Error('Invalid release signature path');
  }
  if (list.length !== Object.keys(record.files).length) throw new Error('Manifest file count mismatch');
  for (const file of list) {
    if (!Object.hasOwn(record.files, file) || await sha256(join(root, file)) !== record.files[file]) {
      throw new Error('Package SHA256 verification failed');
    }
  }
  return record;
}

export function release(root, id, verifyPublisher) {
  return verify(root, 'release.json', record => record.id === id && safeId(record.buildId) &&
    record.apiVersion === 1 && /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(record.version), verifyPublisher);
}
