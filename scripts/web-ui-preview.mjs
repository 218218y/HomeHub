import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Preview protocol v1 allows only the existing compiled Gateway dashboard.
export const webUiPreviewAssets = Object.freeze(['gateway-base.css', 'gateway-home.js', 'gateway-icons.svg', 'gateway-presentation.css', 'gateway-style.css']);
const assets = webUiPreviewAssets;
const domain = 'HomeHub Web UI preview release v1\0';
const manifestName = 'web-ui.json';
const signatureName = 'web-ui.sig';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const integer = value => Number.isSafeInteger(value) && value > 0;
const keyOf = (key, kind) => {
  const resolved = key?.type === kind ? key : (kind === 'private' ? createPrivateKey(key) : createPublicKey(key));
  if (resolved.asymmetricKeyType !== 'ed25519') throw new Error('Web UI preview requires an Ed25519 key');
  return resolved;
};
function signedBytes(manifest) { return Buffer.concat([Buffer.from(domain), manifest]); }

async function expectFiles(folder, names) {
  if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid Web UI preview directory');
  const entries = await readdir(folder, { withFileTypes: true });
  if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) {
    throw new Error('Unexpected Web UI preview file set');
  }
}

async function readBounded(folder, name, max) {
  const path = join(folder, name);
  const listed = await lstat(path);
  if (!listed.isFile() || listed.size < 1 || listed.size > max) throw new Error('Invalid Web UI preview file size or type');
  const file = await open(path, 'r');
  try {
    const opened = await file.stat();
    if (opened.dev !== listed.dev || opened.ino !== listed.ino || opened.size !== listed.size) throw new Error('Web UI preview file changed');
    const content = Buffer.alloc(listed.size + 1);
    let length = 0;
    while (length < content.length) {
      const { bytesRead } = await file.read(content, length, content.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== listed.size) throw new Error('Web UI preview file changed');
    return content.subarray(0, length);
  } finally { await file.close(); }
}

const maxAssetBytes = 2 * 1024 * 1024;

export async function readFactoryWebUi(folder) {
  await expectFiles(folder, assets);
  const files = new Map();
  for (const name of assets) files.set(name, await readBounded(folder, name, maxAssetBytes));
  const id = sha256(JSON.stringify([...files].map(([name, bytes]) => [name, sha256(bytes)])));
  return { id, files };
}

function validate(manifest) {
  if (!exactKeys(manifest, ['schema', 'channel', 'source', 'sequence', 'connectorApi', 'entries', 'files']) ||
      manifest.schema !== 1 || manifest.channel !== 'preview' || typeof manifest.source !== 'string' ||
      !/^[a-f0-9]{40}$/.test(manifest.source) || !integer(manifest.sequence) ||
      !exactKeys(manifest.connectorApi, ['min', 'max']) || !integer(manifest.connectorApi.min) ||
      !integer(manifest.connectorApi.max) || manifest.connectorApi.min > manifest.connectorApi.max ||
      !exactKeys(manifest.entries, ['dashboard']) || manifest.entries.dashboard !== 'gateway-home.js' ||
      !exactKeys(manifest.files, assets)) throw new Error('Invalid Web UI preview manifest');
  for (const name of assets) {
    const file = manifest.files[name];
    if (!exactKeys(file, ['size', 'sha256']) || !integer(file.size) || file.size > maxAssetBytes ||
        typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Invalid Web UI preview asset record');
  }
}

// The caller builds in a private stage. Publish these exact buffers together,
// using a release directory distinct from the Cloudflare shell output.
export async function signWebUiPreview(folder, { source, sequence, connectorApi, privateKey }) {
  const signingKey = keyOf(privateKey, 'private');
  await expectFiles(folder, assets);
  const files = new Map();
  for (const name of assets) files.set(name, await readBounded(folder, name, maxAssetBytes));
  const record = { schema: 1, channel: 'preview', source, sequence, connectorApi,
    entries: { dashboard: 'gateway-home.js' },
    files: Object.fromEntries([...files].map(([name, bytes]) => [name, { size: bytes.length, sha256: sha256(bytes) }])) };
  validate(record);
  const manifest = Buffer.from(JSON.stringify(record) + '\n');
  files.set(manifestName, manifest);
  files.set(signatureName, sign(null, signedBytes(manifest), signingKey));
  return files;
}

// 'trustedKey' and the sequence floor come from the caller's trusted policy.
// A key shipped alongside an untrusted release does not establish trust.
export async function verifyWebUiPreview(folder, { trustedKey, connectorApi, minimumSequence }) {
  if (!integer(connectorApi) || !integer(minimumSequence)) throw new Error('Invalid Web UI preview policy');
  const trusted = keyOf(trustedKey, 'public');
  await expectFiles(folder, [...assets, manifestName, signatureName]);
  const manifest = await readBounded(folder, manifestName, 8192);
  const signature = await readBounded(folder, signatureName, 64);
  if (signature.length !== 64 || !verify(null, signedBytes(manifest), trusted, signature)) throw new Error('Invalid Web UI preview signature');
  const release = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest));
  validate(release);
  if (connectorApi < release.connectorApi.min || connectorApi > release.connectorApi.max) throw new Error('Incompatible Web UI preview');
  if (release.sequence < minimumSequence) throw new Error('Web UI preview is older than policy allows');
  const files = new Map();
  for (const name of assets) {
    const expected = release.files[name];
    const bytes = await readBounded(folder, name, expected.size);
    if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256) throw new Error('Web UI preview integrity check failed');
    files.set(name, bytes);
  }
  return { release, files, manifest, signature, id: sha256(manifest) };
}
