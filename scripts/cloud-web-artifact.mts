import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type GatewayPath = 'local' | 'remote';
export type Gateways = Partial<Record<GatewayPath, string>>;
/** A site configuration that readCloudConfig accepted. */
export type CloudSite = {
  cloudOrigin: string;
  gateways: Readonly<Gateways>;
  preferredOrder: readonly GatewayPath[];
  localHome: string;
};
/** The digest of every public file of a verified build. */
export type CloudReceipt = Readonly<Record<string, string>>;

export const cloudAssets = Object.freeze([
  'favicon.svg',
  'homehub.webmanifest',
  'homehub-192.png',
  'homehub-512.png',
  'heebo-hebrew.woff2',
  'heebo-latin.woff2',
]);
export const cloudSources = Object.freeze(['index.html', 'site.css', 'site.js', 'connection-paths.js']);
/** Written once for the site and the gateway page: how to open the screen of the home computer. */
export const sharedModule = 'remote-desktop.js';
export const publicFiles = Object.freeze([...cloudSources, ...cloudAssets, sharedModule, 'site-config.js', '_headers']);
/** The gateway paths a site may have; this is also their order when the configuration gives none. */
export const gatewayPaths: readonly GatewayPath[] = Object.freeze<GatewayPath[]>(['local', 'remote']);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The site's generated files for a configuration read by readCloudConfig. */
export function cloudGeneratedFiles({ cloudOrigin, gateways, preferredOrder, localHome }: CloudSite) {
  const paths = gatewayPaths.filter(path => gateways[path]);
  if (!Array.isArray(preferredOrder) || typeof localHome !== 'string')
    throw new Error('Cloud configuration is incomplete; read it with readCloudConfig');
  const order = [...new Set([...preferredOrder, ...paths])].filter(path => paths.includes(path));
  const origins = paths.map(path => gateways[path]);
  // Each gateway may be probed (connect-src), framed (frame-src) and delegated the
  // features its pages use; no other origin is named.
  const listed = origins.join(' ');
  const delegated = (feature: string) => `${feature}=(self ${origins.map(origin => `"${origin}"`).join(' ')})`;
  // The site's local assets are explicitly scoped. Network filters can append
  // their own default-src sources, so avoid a contradictory 'none' list.
  const csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src ${listed}; frame-src ${listed}; font-src 'self'; media-src 'none'; worker-src 'none'; child-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`;
  const permissions = [
    'microphone',
    'clipboard-write',
    'fullscreen',
    'local-network',
    'local-network-access',
    'loopback-network',
  ]
    .map(delegated)
    .join(', ');
  const config = Object.fromEntries(paths.map(path => [path, gateways[path]]));
  // The site has no HTTP version. Its subdomains are not named: the gateways answer for themselves.
  const transport = 'max-age=31536000';
  return {
    'site-config.js':
      `export const cloudOrigin = ${JSON.stringify(cloudOrigin)};\nexport const gateways = Object.freeze(${JSON.stringify(config)});\n` +
      `export const preferredOrder = Object.freeze(${JSON.stringify(order)});\nexport const localHome = ${JSON.stringify(localHome)};\n`,
    _headers: `/*\n  Content-Security-Policy: ${csp}\n  X-Frame-Options: DENY\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: origin\n  Strict-Transport-Security: ${transport}\n  Permissions-Policy: ${permissions}\n  Cache-Control: no-store\n`,
  };
}

async function publicBytes(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true });
  if (
    entries.length !== publicFiles.length ||
    entries.some(entry => !entry.isFile() || !publicFiles.includes(entry.name))
  ) {
    throw new Error('Unexpected content in cloud build; nothing uploaded');
  }
  const files = new Map<string, Buffer>();
  for (const name of publicFiles) {
    const path = join(folder, name);
    if (!(await lstat(path)).isFile()) throw new Error('Unsafe public file: ' + name);
    files.set(name, await readFile(path));
  }
  return files;
}

// This is an explicit contract for our small static, root-hosted site, not a
// general HTML parser. All authored URL attributes must be quoted and point to
// published files. Changes introducing dynamic resources need a contract update.
export async function verifyCloudArtifact(folder: string, origins: CloudSite): Promise<CloudReceipt> {
  const files = await publicBytes(folder);
  const bytesOf = (name: string) => {
    const bytes = files.get(name);
    if (!bytes) throw new Error('Missing public file: ' + name);
    return bytes;
  };
  const text = (name: string) => bytesOf(name).toString('utf8');
  for (const [name, expected] of Object.entries(cloudGeneratedFiles(origins))) {
    if (text(name) !== expected) throw new Error('Cloud configuration mismatch: ' + name);
  }
  const html = text('index.html');
  const expectedRefs = [
    '/favicon.svg',
    '/heebo-hebrew.woff2',
    '/heebo-latin.woff2',
    '/homehub.webmanifest',
    '/site.css',
    '/site.js',
  ];
  const refs = [...html.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map(
    match => match[1] ?? match[2] ?? match[3] ?? '',
  );
  if (refs.some(ref => !expectedRefs.includes(ref)) || expectedRefs.some(ref => !refs.includes(ref))) {
    throw new Error('Cloud HTML references an unexpected or missing public path');
  }
  const imports = (name: string, module: string) => text(name).includes(`from './${module}'`);
  if (
    !imports('site.js', 'site-config.js') ||
    !imports('site.js', 'connection-paths.js') ||
    !imports('connection-paths.js', 'site-config.js')
  )
    throw new Error('Cloud module configuration import is missing');
  const manifest = JSON.parse(text('homehub.webmanifest'));
  if (
    manifest.id !== '/' ||
    manifest.start_url !== '/' ||
    manifest.scope !== '/' ||
    !Array.isArray(manifest.icons) ||
    manifest.icons.length !== 2
  ) {
    throw new Error('Invalid cloud install manifest');
  }
  for (const size of [192, 512]) {
    const name = `homehub-${size}.png`;
    const icon = manifest.icons.filter(
      (item: { src?: string; sizes?: string; type?: string } | null) =>
        item?.src === '/' + name && item.sizes === `${size}x${size}` && item.type === 'image/png',
    );
    const png = bytesOf(name);
    if (
      icon.length !== 1 ||
      png.length < 33 ||
      png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.toString('ascii', 12, 16) !== 'IHDR' ||
      png.readUInt32BE(16) !== size ||
      png.readUInt32BE(20) !== size
    ) {
      throw new Error('Invalid cloud icon: ' + name);
    }
  }
  return Object.freeze(Object.fromEntries([...files].map(([name, bytes]) => [name, digest(bytes)])));
}

// Copy the verified bytes, not a second read of a mutable path. The build's
// receipt remains private and is not added to the public upload directory.
export async function snapshotPublicFiles(source: string, destination: string, receipt: CloudReceipt | undefined) {
  const files = await publicBytes(source);
  if (
    !receipt ||
    Object.keys(receipt).length !== publicFiles.length ||
    [...files].some(([name, bytes]) => receipt[name] !== digest(bytes))
  ) {
    throw new Error('Cloud build changed after verification; nothing uploaded');
  }
  await mkdir(destination);
  for (const [name, bytes] of files) await writeFile(join(destination, name), bytes, { flag: 'wx' });
}
