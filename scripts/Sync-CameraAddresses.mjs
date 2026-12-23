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

const run = promisify(execFile);
const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const identity = ({ did, model, lens }) => JSON.stringify([did, model, lens]);
const physical = ({ did, model }) => JSON.stringify([did, model]);
const files = ['go2rtc.yaml', 'camera-addresses.json', 'camera-address-recovery.json'];
const optional = file =>
  fs.readFile(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
const readJson = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));

function catalog(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid camera inventory');
  const devices = new Map();
  const hosts = new Map();
  for (const source of Object.values(value)) {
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

function referenceCatalog(reference) {
  const next = catalog(reference);
  if (!next.size) throw new Error('Reference contains no supported cameras');
  if (new Set([...next.values()].map(physical)).size !== new Set([...next.values()].map(s => s.host)).size) {
    throw new Error('Different cameras share a reference IP; no files changed');
  }
  return next;
}

export function planAddresses(text, current, reference, referenceText) {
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
    Object.entries(current).map(([name, source]) => [name, { ...source, host: next.get(identity(source)).host }]),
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
        (line, prefix, quote, raw, suffix) => {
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
          if (!source || url.hostname !== source.host || source.host === target.host) return line;
          const replacement = raw.replace(
            /^(xiaomi:\/\/[^/?#]*@)([^:/?#]+)(?=[:/?#]|$)/,
            (_, authority) => authority + target.host,
          );
          return prefix + quote + replacement + quote + suffix;
        },
      );
    })
    .join('');
  const changes = Object.entries(expected)
    .filter(([name, source]) => source.host !== current[name].host)
    .map(([name, source]) => ({ name, previous: current[name].host, address: source.host }));
  return { result, expected, changes };
}

async function atomic(file, bytes) {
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
  if (args.length < 1 || args.length > 2 || (args.length === 2 && args[1] !== '--apply')) {
    throw new Error('Usage: node scripts/Sync-CameraAddresses.mjs REFERENCE_YAML [--apply]');
  }
  const apply = args[1] === '--apply';
  const local = process.env.LOCALAPPDATA;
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
  if (pointer && !id(release)) throw new Error('Invalid Platform pointer');
  const validator = join(install, ...(pointer ? ['runtime', release] : ['platform']), 'camera-config.exe');
  const inventory = async path => {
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
  const reference = resolve(args[0]);
  const originals = await Promise.all(files.map(name => optional(join(directory, name))));
  if (!originals[0]) throw new Error('Active go2rtc.yaml is missing');
  const current = await inventory(config);
  const referenceBytes = await fs.readFile(reference);
  const discovered = await inventory(reference);
  if (!isDeepStrictEqual(await fs.readFile(reference), referenceBytes))
    throw new Error('Reference changed during validation; retry');
  const plan = planAddresses(originals[0].toString('utf8'), current, discovered, referenceBytes.toString('utf8'));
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
        resetAddressState: files.slice(1).filter((_, index) => originals[index + 1] !== null),
        mode: apply ? 'apply' : 'preview',
      },
      null,
      2,
    ),
  );
  if (!apply) return;
  await assertStopped();
  for (let i = 0; i < files.length; i++) {
    if (!isDeepStrictEqual(await optional(join(directory, files[i])), originals[i]))
      throw new Error('Camera configuration changed during preview; retry');
  }
  // All known Xiaomi channels matched. Address overrides and the old journal
  // describe the previous network, not user preferences. Back up before resetting.
  const backup = join(data, 'camera-address-maintenance', randomUUID());
  await fs.mkdir(backup, { recursive: true, mode: 0o700 });
  for (let i = 0; i < files.length; i++)
    if (originals[i] !== null) {
      await fs.writeFile(join(backup, files[i]), originals[i], { flag: 'wx', mode: 0o600 });
    }
  console.log('Backup: ' + backup);
  const touched = [];
  try {
    await assertStopped();
    // Reset derived state before publishing YAML. An interrupted run can be
    // repeated while stopped; the original files remain in the backup.
    for (const i of [1, 2, 0]) {
      if (originals[i] === null) continue;
      await atomic(join(directory, files[i]), i === 0 ? plan.result : '{}\n');
      touched.push(i);
    }
    if (!isDeepStrictEqual(await inventory(config), plan.expected))
      throw new Error('Installed inventory verification failed');
  } catch {
    const restored = await Promise.allSettled(
      touched.reverse().map(i => atomic(join(directory, files[i]), originals[i])),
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
    console.error(error.message);
    process.exitCode = 1;
  });
}
