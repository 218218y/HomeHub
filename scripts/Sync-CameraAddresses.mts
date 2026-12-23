// Offline operator tool: refresh the active installed Camera generation from a
// trusted go2rtc discovery snapshot. Never put account credentials in source.
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
import { privateAddress } from '../shared/node/camera-persistence.mts';
import { retryFileAccess } from '../shared/node/atomic-json.mts';
import { hasCode } from './error-code.mts';

/** One stream of the inventory that camera-config.exe reads from the YAML. */
type Source = { singleSource: boolean; did: string; model: string; lens: string; host: string };
type Inventory = Record<string, Source>;
type Change = { name: string; previous: string | null; address: string };
type Plan = { result: string; expected: Inventory; changes: Change[]; initialize?: boolean };

const run = promisify(execFile);
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const identity = ({ did, model, lens }: { did: string | null; model: string | null; lens: string }) =>
  JSON.stringify([did, model, lens]);
const physical = ({ did, model }: Source) => JSON.stringify([did, model]);
const files: readonly [yaml: string, addresses: string, recovery: string] = [
  'go2rtc.yaml',
  'camera-addresses.json',
  'camera-address-recovery.json',
];
const optional = (file: string) =>
  fs.readFile(file).catch(error => {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  });
const readJson = async (file: string) => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

function catalog(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid camera inventory');
  const devices = new Map<string, Source>();
  const hosts = new Map<string, string>();
  for (const source of Object.values(value) as Source[]) {
    if (
      !source?.singleSource ||
      !source.did ||
      !source.model ||
      !['0', '1'].includes(source.lens) ||
      !privateAddress(source.host)
    ) {
      throw new Error('Unsupported camera source; no files changed');
    }
    const key = identity(source);
    if (devices.has(key)) throw new Error('Duplicate camera/lens identity; no files changed');
    devices.set(key, source);
    const group = physical(source);
    if (hosts.has(group) && hosts.get(group) !== source.host)
      throw new Error('Different addresses for the same camera');
    hosts.set(group, source.host);
  }
  return devices;
}

function referenceCatalog(reference: unknown) {
  const next = catalog(reference);
  if (!next.size) throw new Error('Reference contains no supported cameras');
  if (new Set([...next.values()].map(physical)).size !== new Set([...next.values()].map(s => s.host)).size) {
    throw new Error('Different cameras share a reference IP; no files changed');
  }
  return next;
}

export function planAddresses(text: string, current: Inventory, reference: Inventory, referenceText?: string): Plan {
  const old = catalog(current);
  const next = referenceCatalog(reference);
  if (!old.size && /^\uFEFF?\s*streams:[ \t]*\{[ \t]*\}\s*$/u.test(text) && typeof referenceText === 'string') {
    return {
      result: referenceText,
      expected: reference,
      changes: Object.entries(reference).map(([name, source]) => ({ name, previous: null, address: source.host })),
      initialize: true,
    };
  }
  if (!next.size || old.size !== next.size || [...old.keys()].some(key => !next.has(key))) {
    throw new Error('Camera/lens inventories differ; no files changed. Review the configurations before importing.');
  }
  const expected = Object.fromEntries(
    Object.entries(current).map(([name, source]) => [
      name,
      { ...source, host: next.get(identity(source))?.host ?? source.host },
    ]),
  );
  // Only replace the authority host of ordinary, single-line scalar YAML
  // sources. Comments, names, tokens, URL parameters and encoding stay intact.
  // The installed YAML parser validates the result against the entire expected inventory.
  let inStreams = false;
  const result = text
    .split(/(\r\n|\n|\r)/)
    .map(line => {
      const content = line.replace(/^\uFEFF/, '');
      if (/^streams:[ \t]*(?:#.*)?$/.test(content)) {
        inStreams = true;
        return line;
      }
      if (/^[^\s#]/.test(content)) inStreams = false;
      if (!inStreams || /^\s*#/.test(content)) return line;
      return line.replace(
        /^([ \t]*(?:-[ \t]+|[^#\r\n]+?:[ \t]+))(["']?)(xiaomi:\/\/[^\s"'#]+)\2([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/gm,
        (line: string, prefix: string, quote: string, raw: string, suffix: string) => {
          let url;
          try {
            url = new URL(raw);
          } catch {
            return line;
          }
          const model = url.searchParams.get('model');
          const did = url.searchParams.get('did');
          const lens = model === 'mxiang.camera.c500os' && url.searchParams.get('channel') === '2' ? '1' : '0';
          const key = identity({ did, model, lens });
          const source = old.get(key);
          const target = next.get(key);
          if (!source || !target || url.hostname !== source.host || source.host === target.host) return line;
          const replacement = raw.replace(
            /^(xiaomi:\/\/[^/?#]*@)([^:/?#]+)(?=[:/?#]|$)/,
            (_, authority: string) => authority + target.host,
          );
          return prefix + quote + replacement + quote + suffix;
        },
      );
    })
    .join('');
  const changes = Object.entries(expected)
    .map(([name, source]) => ({ name, previous: current[name]?.host ?? null, address: source.host }))
    .filter(change => change.address !== change.previous);
  return { result, expected, changes };
}

async function atomic(file: string, bytes: string | Uint8Array) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await retryFileAccess(() => fs.rename(temp, file));
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [snapshot] = args;
  if (!snapshot || args.length > 2 || (args.length === 2 && args[1] !== '--apply')) {
    throw new Error('Usage: node scripts/Sync-CameraAddresses.mts REFERENCE_YAML [--apply]');
  }
  const apply = args[1] === '--apply';
  const local = process.env.LOCALAPPDATA ?? '';
  if (!local && !(process.env.HOMEHUB_DATA && process.env.HOMEHUB_INSTALL)) throw new Error('LOCALAPPDATA is missing');
  const data = resolve(process.env.HOMEHUB_DATA || join(local, 'HomeHub'));
  const install = resolve(process.env.HOMEHUB_INSTALL || join(local, 'Programs', 'HomeHub'));
  const stateFile = join(data, 'state', 'camera.json');
  const transaction = join(data, 'state', 'camera.transaction.json');
  const state = await readJson(stateFile);
  if (!id(state?.active?.generation) || !id(state?.active?.buildId))
    throw new Error('No valid installed Camera generation');
  async function assertStopped() {
    const current = await readJson(stateFile);
    if (
      current.desired !== 'stopped' ||
      !isDeepStrictEqual(current.active, state.active) ||
      (await optional(transaction))
    ) {
      throw new Error('Stop Camera with Manage.cmd stop camera and finish all maintenance before applying');
    }
  }
  if (apply) await assertStopped();
  const directory = join(data, 'apps', 'camera', state.active.generation);
  const pointer = await optional(join(install, 'platform.active'));
  const release = pointer?.toString('utf8').trim();
  if (release !== undefined && !id(release)) throw new Error('Invalid Platform pointer');
  const validator = join(
    install,
    ...(release === undefined ? ['platform'] : ['runtime', release]),
    'camera-config.exe',
  );
  const inventory = async (path: string): Promise<Inventory> => {
    try {
      const { stdout } = await run(validator, [path], {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch {
      throw new Error('Installed camera-config validator is missing or rejected the YAML; no files changed');
    }
  };
  const config = join(directory, files[0]);
  const reference = resolve(snapshot);
  const originals = await Promise.all(
    files.map(async name => ({ name, bytes: await optional(join(directory, name)) })),
  );
  const [yaml, ...derived] = originals;
  if (!yaml?.bytes) throw new Error('Active go2rtc.yaml is missing');
  const current = await inventory(config);
  const referenceBytes = await fs.readFile(reference);
  const discovered = await inventory(reference);
  if (!isDeepStrictEqual(await fs.readFile(reference), referenceBytes))
    throw new Error('Reference changed during validation; retry');
  const plan = planAddresses(yaml.bytes.toString('utf8'), current, discovered, referenceBytes.toString('utf8'));
  if (plan.initialize && resolve(reference) === resolve(config))
    throw new Error('Reference must be an external discovery snapshot');
  const candidate = join(directory, '.camera-address-preview-' + randomUUID() + '.yaml');
  try {
    await fs.writeFile(candidate, plan.result, { flag: 'wx', mode: 0o600 });
    if (!isDeepStrictEqual(await inventory(candidate), plan.expected))
      throw new Error('Candidate inventory differs; unsupported YAML format; no files changed');
  } finally {
    await fs.rm(candidate, { force: true });
  }
  console.log(
    JSON.stringify(
      {
        channels: Object.keys(plan.expected).length,
        initialize: Boolean(plan.initialize),
        changes: plan.changes,
        resetAddressState: derived.filter(file => file.bytes !== null).map(file => file.name),
        mode: apply ? 'apply' : 'preview',
      },
      null,
      2,
    ),
  );
  if (!apply) return;
  await assertStopped();
  for (const { name, bytes } of originals) {
    if (!isDeepStrictEqual(await optional(join(directory, name)), bytes))
      throw new Error('Camera configuration changed during preview; retry');
  }
  // All known Xiaomi channels matched. Address overrides and the old journal
  // describe the previous network, not user preferences. Back up before resetting.
  const backup = join(data, 'camera-address-maintenance', randomUUID());
  await fs.mkdir(backup, { recursive: true, mode: 0o700 });
  for (const { name, bytes } of originals)
    if (bytes !== null) await fs.writeFile(join(backup, name), bytes, { flag: 'wx', mode: 0o600 });
  console.log('Backup: ' + backup);
  const touched: { name: string; bytes: Buffer }[] = [];
  try {
    await assertStopped();
    // Reset derived state before publishing YAML. An interrupted run can be
    // repeated while stopped; the original files remain in the backup.
    for (const file of [...derived, yaml]) {
      const { name, bytes } = file;
      if (bytes === null) continue;
      await atomic(join(directory, name), file === yaml ? plan.result : '{}\n');
      touched.push({ name, bytes });
    }
    if (!isDeepStrictEqual(await inventory(config), plan.expected))
      throw new Error('Installed inventory verification failed');
  } catch {
    const restored = await Promise.allSettled(
      touched.reverse().map(({ name, bytes }) => atomic(join(directory, name), bytes)),
    );
    throw new Error(
      restored.every(r => r.status === 'fulfilled')
        ? 'Update failed; original files restored. Keep Camera stopped.'
        : 'Update failed; restore the backup manually before starting Camera.',
    );
  }
  console.log('Camera addresses updated. Start Camera with Manage.cmd start camera.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
