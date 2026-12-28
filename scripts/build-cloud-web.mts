import { readFile, writeFile, mkdir, mkdtemp, copyFile, rm, lstat, rename, realpath, readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { cloudOrigins } from '../platform/cloud-origin.mts';
import type { Unchecked } from '../platform/unchecked.mts';
import { hasCode } from './error-code.mts';

import {
  cloudAssets as assets,
  cloudSources as sources,
  gatewayPaths,
  publicFiles,
  sharedModule,
  cloudGeneratedFiles,
  verifyCloudArtifact,
} from './cloud-web-artifact.mts';
import type { CloudReceipt, CloudSite, GatewayPath, Gateways } from './cloud-web-artifact.mts';
export { gatewayPaths, publicFiles } from './cloud-web-artifact.mts';
const root = fileURLToPath(new URL('../', import.meta.url));
const plain = (value: unknown): value is Record<string, Unchecked> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
// {cloudOrigin, gateways: {local, remote}, preferredOrder?, localHome?}: "local" is the gateway on
// this computer, "remote" the home computer over Tailscale. preferredOrder is the site's default
// order of the two (each browser may choose its own); without it local comes first. localHome is
// the local HomeHub address offered on a failure screen, by default the Hub on this computer.
// The earlier {cloudOrigin, gatewayOrigin} is still accepted and means a local gateway only.
const optionalKeys = ['preferredOrder', 'localHome'];
export async function readCloudConfig(configPath: string): Promise<CloudSite> {
  const config: Unchecked = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''));
  const keys = plain(config) ? Object.keys(config) : [];
  const required = keys.includes('gateways') ? ['cloudOrigin', 'gateways'] : ['cloudOrigin', 'gatewayOrigin'];
  const shaped =
    required.every(key => keys.includes(key)) &&
    keys.every(key => required.includes(key) || optionalKeys.includes(key));
  const requested: unknown = !shaped
    ? null
    : keys.includes('gateways')
      ? config.gateways
      : { local: config.gatewayOrigin };
  if (
    !plain(requested) ||
    !Object.keys(requested).length ||
    Object.keys(requested).some(path => !gatewayPaths.some(known => known === path))
  ) {
    throw new Error(
      'Invalid cloud web configuration: use {"cloudOrigin": ..., "gateways": {"local": ..., "remote": ...}, "preferredOrder": [...]}',
    );
  }
  const registry = JSON.parse(await readFile(join(root, 'config/apps.json'), 'utf8'));
  let cloudOrigin = '';
  const gateways: Gateways = {};
  for (const path of gatewayPaths.filter(name => Object.hasOwn(requested, name))) {
    const pair = cloudOrigins(config.cloudOrigin, requested[path]);
    if (Object.values(registry.ports).includes(Number(new URL(pair.gatewayOrigin).port)))
      throw new Error('LAN gateway port is reserved for a HomeHub engine');
    cloudOrigin = pair.cloudOrigin;
    gateways[path] = pair.gatewayOrigin;
  }
  const hosts = Object.values(gateways).map(origin => new URL(origin).hostname);
  if (new Set(hosts).size !== hosts.length) throw new Error('Each gateway path needs its own hostname');
  const configured = gatewayPaths.filter(path => Object.hasOwn(gateways, path));
  let preferredOrder: readonly GatewayPath[] = configured;
  if (Object.hasOwn(config, 'preferredOrder')) {
    const listed: GatewayPath[] = config.preferredOrder;
    if (
      !Array.isArray(listed) ||
      !listed.length ||
      listed.some(path => !configured.includes(path)) ||
      new Set(listed).size !== listed.length
    ) {
      throw new Error('preferredOrder lists configured gateway paths ("local", "remote"), each at most once');
    }
    // A configured path that is not listed keeps its place after the listed ones.
    preferredOrder = [...listed, ...configured.filter(path => !listed.includes(path))];
  }
  let localHome = `http://127.0.0.1:${registry.ports.hub}/`;
  if (Object.hasOwn(config, 'localHome')) {
    const value = config.localHome;
    const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
    // A plain navigation to this computer's Hub; the site never frames or fetches it.
    if (
      !url ||
      url.href !== value ||
      url.href !== url.origin + '/' ||
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      !url.port
    ) {
      throw new Error('localHome is the local Hub address, such as http://127.0.0.1:' + registry.ports.hub + '/');
    }
    localHome = url.href;
  }
  return { cloudOrigin, gateways: Object.freeze(gateways), preferredOrder: Object.freeze(preferredOrder), localHome };
}

type AfterPublish = (output: string, site: CloudSite, receipt: CloudReceipt) => Promise<void>;
export async function buildCloudWeb(configPath: string, workspacePath = root, afterPublish?: AfterPublish) {
  const site = await readCloudConfig(configPath);
  await mkdir(workspacePath, { recursive: true });
  if ((await lstat(workspacePath)).isSymbolicLink()) throw new Error('Workspace directory must not be a link');
  const workspace = await realpath(workspacePath);
  const lock = join(workspace, '.cloud-web-build.lock');
  await mkdir(lock); // Exclusive; never overwrite another build.
  let stage: string | undefined;
  let previous: string | undefined;
  let published = false;
  const destination = join(workspace, 'dist');
  try {
    stage = await mkdtemp(join(workspace, '.cloud-web-stage-'));
    for (const name of sources) await copyFile(join(root, 'cloud-web', name), join(stage, name));
    for (const name of assets) await copyFile(join(root, 'shared/ui', name), join(stage, name));
    await copyFile(join(root, 'platform/remote-desktop.mjs'), join(stage, sharedModule));
    for (const [name, content] of Object.entries(cloudGeneratedFiles(site)))
      await writeFile(join(stage, name), content);
    const receipt = await verifyCloudArtifact(stage, site);
    const existing = await lstat(destination).catch(error => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('Unsafe cloud-web output directory');
      // Never delete an unrelated dist directory or a directory containing private files.
      // A build of an earlier version may hold fewer files, but always the two that only a build writes.
      const entries = await readdir(destination, { withFileTypes: true });
      const built = ['site-config.js', '_headers'].every(name => entries.some(entry => entry.name === name));
      const foreign = entries.some(entry => !entry.isFile() || !publicFiles.includes(entry.name));
      if (entries.length && (!built || foreign))
        throw new Error('dist contains unrelated files; move them before building');
      previous = join(lock, 'previous');
      await rename(destination, previous);
    }
    try {
      await rename(stage, destination);
      published = true;
    } catch (error) {
      if (previous) await rename(previous, destination);
      throw error;
    }
    if (afterPublish) await afterPublish(destination, site, receipt);
    return destination;
  } finally {
    if (stage && !published) await rm(stage, { recursive: true, force: true });
    // Preserve a previous valid build if rollback itself failed.
    if (
      published ||
      !previous ||
      !(await lstat(previous).catch(error => {
        if (!hasCode(error, 'ENOENT')) throw error;
      }))
    ) {
      await rm(lock, { recursive: true, force: true });
    }
  }
}
export async function defaultCloudConfig() {
  const local = join(root, 'config/cloud-web.local.json');
  try {
    await lstat(local);
    return local;
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return join(root, 'config/cloud-web.example.json');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const config = process.argv[2] ? resolve(process.argv[2]) : await defaultCloudConfig();
  console.log('Cloud upload directory: ' + (await buildCloudWeb(config)));
}
