import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestName, readBounded, sha256, signWebUi, signatureName } from '../platform/web-ui-release.mts';

type Release = Omit<Parameters<typeof signWebUi>[1], 'channel'>;
export async function publishGatewayWebUi(bundle: string, output: string, options: Release) {
  const files = await signWebUi(bundle, { ...options, channel: 'gateway' });
  const signed = [manifestName, signatureName].map(name => {
    const bytes = files.get(name);
    if (!bytes) throw new Error('The signed release has no ' + name);
    return { name, bytes };
  });
  const manifest = signed[0]?.bytes ?? '';
  const id = sha256(manifest);
  await mkdir(output);
  try {
    const release = join(output, 'releases', id);
    await mkdir(release, { recursive: true });
    for (const [name, bytes] of files) await writeFile(join(release, name), bytes, { flag: 'wx' });
    for (const { name, bytes } of signed) await writeFile(join(output, name), bytes, { flag: 'wx' });
    return id;
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const [output, sequence, min, max, key, ...extra] = process.argv.slice(2);
  if (
    !output ||
    !key ||
    !isAbsolute(output) ||
    !isAbsolute(key) ||
    extra.length ||
    ![sequence, min, max].every(value => /^[1-9]\d{0,15}$/.test(value ?? '') && Number.isSafeInteger(Number(value))) ||
    Number(min) > Number(max)
  ) {
    throw new Error(
      'Use node scripts/publish-web-ui.mts ABSOLUTE_NEW_OUTPUT SEQUENCE MIN_API MAX_API ABSOLUTE_PRIVATE_KEY',
    );
  }
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  const source = git('rev-parse', 'HEAD');
  if (git('status', '--porcelain')) throw new Error('Publish from a clean Git checkout');
  const privateKey = await readBounded(dirname(key), basename(key), 8192);
  const stage = await mkdtemp(join(tmpdir(), 'homehub-signed-ui-'));
  try {
    const bundle = join(stage, 'bundle');
    execFileSync(process.execPath, ['hub/build-gateway.mts', bundle], { cwd, stdio: 'inherit', windowsHide: true });
    if (git('rev-parse', 'HEAD') !== source || git('status', '--porcelain'))
      throw new Error('Checkout changed while building');
    const destination = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
    const id = await publishGatewayWebUi(bundle, destination, {
      source,
      sequence: Number(sequence),
      connectorApi: { min: Number(min), max: Number(max) },
      privateKey,
    });
    console.log(id);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
