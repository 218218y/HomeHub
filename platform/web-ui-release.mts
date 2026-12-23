import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

type KeyInput = import('node:crypto').KeyObject | string | Buffer;
export type WebUiPolicy = { trustedKey: KeyInput; connectorApi: number; minimumSequence: number; channel: string };
type WebUiManifest = {
  schema: 1;
  channel: string;
  source: string;
  sequence: number;
  connectorApi: { min: number; max: number };
  entries: { dashboard: 'gateway-home.js' };
  files: Record<string, { size: number; sha256: string }>;
};

// Version 1 allows the compiled Gateway dashboard and its presentation assets.
export const webUiAssets = Object.freeze([
  'gateway-base.css',
  'gateway-home.js',
  'gateway-icons.svg',
  'gateway-presentation.css',
  'gateway-style.css',
]);
const assets = webUiAssets;
export class WebUiReleaseError extends Error {
  expose = true;
}
const domains = Object.freeze({
  preview: 'HomeHub Web UI preview release v1\0',
  gateway: 'HomeHub installed gateway Web UI release v1\0',
});
export const gatewayDashboardApi = 1;
export const manifestName = 'web-ui.json';
export const signatureName = 'web-ui.sig';
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const exactKeys = <K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const keyOf = (key: KeyInput, kind: 'private' | 'public') => {
  const resolved =
    typeof key === 'object' && 'type' in key && key.type === kind
      ? key
      : kind === 'private'
        ? createPrivateKey(key as string | Buffer)
        : createPublicKey(key);
  if (resolved.asymmetricKeyType !== 'ed25519') throw new WebUiReleaseError('Web UI release requires an Ed25519 key');
  return resolved;
};
function signedBytes(manifest: Buffer, channel: string) {
  if (!Object.hasOwn(domains, channel)) throw new WebUiReleaseError('Invalid Web UI release channel');
  return Buffer.concat([Buffer.from(domains[channel as keyof typeof domains]), manifest]);
}

async function expectFiles(folder: string, names: readonly string[]) {
  if (!(await lstat(folder)).isDirectory()) throw new WebUiReleaseError('Invalid Web UI release directory');
  const entries = await readdir(folder, { withFileTypes: true });
  if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) {
    throw new WebUiReleaseError('Unexpected Web UI release file set');
  }
}

export async function readBounded(folder: string, name: string, max: number) {
  const path = join(folder, name);
  const listed = await lstat(path);
  if (!listed.isFile() || listed.nlink !== 1 || listed.size < 1 || listed.size > max)
    throw new WebUiReleaseError('Invalid Web UI release file size or type');
  const file = await open(path, 'r');
  try {
    const opened = await file.stat();
    if (opened.dev !== listed.dev || opened.ino !== listed.ino || opened.size !== listed.size)
      throw new WebUiReleaseError('Web UI release file changed');
    const content = Buffer.alloc(listed.size + 1);
    let length = 0;
    while (length < content.length) {
      const { bytesRead } = await file.read(content, length, content.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== listed.size) throw new WebUiReleaseError('Web UI release file changed');
    return content.subarray(0, length);
  } finally {
    await file.close();
  }
}

const maxAssetBytes = 2 * 1024 * 1024;

export async function readFactoryWebUi(folder: string) {
  await expectFiles(folder, assets);
  const files = new Map();
  for (const name of assets) files.set(name, await readBounded(folder, name, maxAssetBytes));
  const id = sha256(JSON.stringify([...files].map(([name, bytes]) => [name, sha256(bytes)])));
  return { id, files };
}

function validate(manifest: unknown, channel: string): asserts manifest is WebUiManifest {
  if (
    !exactKeys(manifest, ['schema', 'channel', 'source', 'sequence', 'connectorApi', 'entries', 'files']) ||
    manifest.schema !== 1 ||
    manifest.channel !== channel ||
    typeof manifest.source !== 'string' ||
    !/^[a-f0-9]{40}$/.test(manifest.source) ||
    !integer(manifest.sequence) ||
    !exactKeys(manifest.connectorApi, ['min', 'max']) ||
    !integer(manifest.connectorApi.min) ||
    !integer(manifest.connectorApi.max) ||
    manifest.connectorApi.min > manifest.connectorApi.max ||
    !exactKeys(manifest.entries, ['dashboard']) ||
    manifest.entries.dashboard !== 'gateway-home.js' ||
    !exactKeys(manifest.files, assets)
  )
    throw new WebUiReleaseError('Invalid Web UI release manifest');
  for (const name of assets) {
    const file = manifest.files[name];
    if (
      !exactKeys(file, ['size', 'sha256']) ||
      !integer(file.size) ||
      file.size > maxAssetBytes ||
      typeof file.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      throw new WebUiReleaseError('Invalid Web UI release asset record');
  }
}

// The caller builds in a private stage. Publish these exact buffers together,
// using a release directory distinct from the Cloudflare shell output.
export async function signWebUi(
  folder: string,
  {
    source,
    sequence,
    connectorApi,
    privateKey,
    channel,
  }: {
    source: string;
    sequence: number;
    connectorApi: { min: number; max: number };
    privateKey: KeyInput;
    channel: string;
  },
) {
  const signingKey = keyOf(privateKey, 'private');
  await expectFiles(folder, assets);
  const files = new Map();
  for (const name of assets) files.set(name, await readBounded(folder, name, maxAssetBytes));
  const record = {
    schema: 1,
    channel,
    source,
    sequence,
    connectorApi,
    entries: { dashboard: 'gateway-home.js' },
    files: Object.fromEntries([...files].map(([name, bytes]) => [name, { size: bytes.length, sha256: sha256(bytes) }])),
  };
  validate(record, channel);
  const manifest = Buffer.from(JSON.stringify(record) + '\n');
  files.set(manifestName, manifest);
  files.set(signatureName, sign(null, signedBytes(manifest, channel), signingKey));
  return files;
}

// 'trustedKey' and the sequence floor come from the caller's trusted policy.
// A key shipped alongside an untrusted release does not establish trust.
export function verifyWebUiManifest(
  manifest: unknown,
  signature: unknown,
  { trustedKey, connectorApi, minimumSequence, channel }: WebUiPolicy,
) {
  if (!integer(connectorApi) || !integer(minimumSequence)) throw new WebUiReleaseError('Invalid Web UI release policy');
  const trusted = keyOf(trustedKey, 'public');
  if (
    !Buffer.isBuffer(manifest) ||
    manifest.length > 8192 ||
    !Buffer.isBuffer(signature) ||
    signature.length !== 64 ||
    !verify(null, signedBytes(manifest, channel), trusted, signature)
  )
    throw new WebUiReleaseError('Invalid Web UI release signature');
  const release: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest));
  validate(release, channel);
  if (connectorApi < release.connectorApi.min || connectorApi > release.connectorApi.max)
    throw new WebUiReleaseError('Incompatible Web UI release');
  if (release.sequence < minimumSequence) throw new WebUiReleaseError('Web UI release is older than policy allows');
  return { release, id: sha256(manifest) };
}

export async function verifyWebUi(source: string | Map<string, Buffer>, policy: WebUiPolicy) {
  const names = [...assets, manifestName, signatureName];
  if (source instanceof Map) {
    if (source.size !== names.length || names.some(name => !Buffer.isBuffer(source.get(name)))) {
      throw new WebUiReleaseError('Unexpected Web UI release file set');
    }
  } else await expectFiles(source, names);
  const read = (name: string, size: number) =>
    source instanceof Map ? Buffer.from(source.get(name) as Buffer) : readBounded(source, name, size);
  const manifest = await read(manifestName, 8192);
  const signature = await read(signatureName, 64);
  const { release, id } = verifyWebUiManifest(manifest, signature, policy);
  const files = new Map();
  for (const name of assets) {
    const expected = release.files[name];
    if (!expected) throw new WebUiReleaseError('Invalid Web UI release asset record');
    const bytes = await read(name, expected.size);
    if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256)
      throw new WebUiReleaseError('Web UI release integrity check failed');
    files.set(name, bytes);
  }
  return { release, files, manifest, signature, id };
}
