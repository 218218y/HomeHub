import { readFile, writeFile, mkdir, mkdtemp, copyFile, rm, lstat, rename, realpath, readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { cloudOrigins } from '../platform/cloud-origin.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const assets = ['favicon.svg', 'homehub.webmanifest', 'homehub-192.png', 'homehub-512.png'];
const sources = ['index.html', 'site.css', 'site.js'];
export const publicFiles = Object.freeze([...sources, ...assets, 'site-config.js', '_headers']);
export async function readCloudConfig(configPath) {
  const config = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''));
  if (!config || Object.keys(config).sort().join(',') !== 'cloudOrigin,gatewayOrigin') throw new Error('Invalid cloud web configuration');
  const { cloudOrigin, gatewayOrigin } = cloudOrigins(config.cloudOrigin, config.gatewayOrigin);
  const registry = JSON.parse(await readFile(join(root, 'config/apps.json'), 'utf8'));
  if (Object.values(registry.ports).includes(Number(new URL(gatewayOrigin).port))) throw new Error('LAN gateway port is reserved for a HomeHub engine');
  return { cloudOrigin, gatewayOrigin };
}

export async function buildCloudWeb(configPath, workspacePath = root, afterPublish) {
  const { cloudOrigin, gatewayOrigin } = await readCloudConfig(configPath);
  await mkdir(workspacePath, { recursive: true });
  if ((await lstat(workspacePath)).isSymbolicLink()) throw new Error('Workspace directory must not be a link');
  const workspace = await realpath(workspacePath);
  const lock = join(workspace, '.cloud-web-build.lock');
  await mkdir(lock); // Exclusive; never overwrite another build.
  let stage, previous, published = false;
  const destination = join(workspace, 'dist');
  try {
    stage = await mkdtemp(join(workspace, '.cloud-web-stage-'));
    for (const name of sources) await copyFile(join(root, 'cloud-web', name), join(stage, name));
    for (const name of assets) await copyFile(join(root, 'shared/ui', name), join(stage, name));
    await writeFile(join(stage, 'site-config.js'), `export const cloudOrigin = ${JSON.stringify(cloudOrigin)};\nexport const gatewayOrigin = ${JSON.stringify(gatewayOrigin)};\n`);
    const csp = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; frame-src ${gatewayOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`;
    await writeFile(join(stage, '_headers'), `/*\n  Content-Security-Policy: ${csp}\n  X-Frame-Options: DENY\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: origin\n  Permissions-Policy: fullscreen=(self "${gatewayOrigin}"), local-network=(self "${gatewayOrigin}"), local-network-access=(self "${gatewayOrigin}"), loopback-network=(self "${gatewayOrigin}")\n  Cache-Control: no-store\n`);
    const existing = await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('Unsafe cloud-web output directory');
      // Never delete an unrelated dist directory or a directory containing private files.
      const entries = await readdir(destination, { withFileTypes: true });
      if (entries.length && (entries.length !== publicFiles.length || entries.some(entry => !entry.isFile() || !publicFiles.includes(entry.name)))) {
        throw new Error('dist contains unrelated files or an incomplete build; move them before building');
      }
      previous = join(lock, 'previous');
      await rename(destination, previous);
    }
    try { await rename(stage, destination); published = true; }
    catch (error) { if (previous) await rename(previous, destination); throw error; }
    if (afterPublish) await afterPublish(destination, { cloudOrigin, gatewayOrigin });
    return destination;
  } finally {
    if (stage && !published) await rm(stage, { recursive: true, force: true });
    // Preserve a previous valid build if rollback itself failed.
    if (published || !previous || !(await lstat(previous).catch(error => { if (error.code !== 'ENOENT') throw error; }))) {
      await rm(lock, { recursive: true, force: true });
    }
  }
}
export async function defaultCloudConfig() {
  const local = join(root, 'config/cloud-web.local.json');
  try { await lstat(local); return local; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return join(root, 'config/cloud-web.example.json'); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = process.argv[2] ? resolve(process.argv[2]) : await defaultCloudConfig();
  console.log('Cloud upload directory: ' + await buildCloudWeb(config));
}
