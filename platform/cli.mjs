// @ts-check
import { constants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { codeDir, data, exists, ffprobePath, generation, pipe, registry as loadRegistry, runtime } from './paths.mjs';
import { trustedRelease as release } from './release-trust.mjs';
import { databaseOk, legacySource } from './data.mjs';
import { listeners } from './processes.mts';
import { init, state, token } from './state.mts';
import { events } from './events.mjs';
import { rpc } from './rpc.mts';
import { processEvents } from './diagnostics.mjs';
import { faults } from './faults.mjs';
import { readActivity } from './activity.mjs';
import { manageBackups } from './backup-store.mts';
import { dataLayout, requireDataSchema } from './data-schema.mts';

const exec = promisify(execFile);
const [command, ...args] = process.argv.slice(2);
const expectedLegacyNames = 'Camera Hub|Dreame(?: Web Control)?|Tadiran|Home Lighting|Switcher';

/**
 * The parts of the supervisor's status reply that this command reads.
 * @typedef {{ apps: { id: string, status?: string, url?: string, dependency?: { version?: string } }[],
 *   cluster?: { mode: unknown, state: unknown, lastSync: unknown } }} StatusReply
 */
/**
 * @param {unknown} error
 * @returns {{ code?: unknown, message?: unknown, errorId?: unknown, hubState?: unknown }}
 */
const failureDetails = error => (typeof error === 'object' && error !== null ? error : {});

/** @param {number} minimum */
async function operatorSecret(minimum, maximum = 1024) {
  if (process.stdin.isTTY) throw new Error('Use Manage.cmd to enter the credential securely');
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > maximum) throw new Error('Credential is too long');
    }
    if (size < minimum) throw new Error(`The credential must contain at least ${minimum} UTF-8 bytes`);
    return Buffer.concat(chunks);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

async function autostart() {
  const script = [
    "$ErrorActionPreference='Stop'",
    '$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -match ' +
      "'" +
      expectedLegacyNames +
      "'" +
      " -or $_.TaskName -like 'HomeHub *' } | ForEach-Object { @{ name=$_.TaskName; enabled=$_.State -ne 'Disabled' } })",
    "$services = @(Get-CimInstance Win32_Service | Where-Object { $_.Name -in 'TadiranClimate','HomeLighting' } " +
      '| Select-Object Name,State,StartMode)',
    '@{ tasks=$tasks; services=$services } | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 9000,
    });
    const output = JSON.parse(stdout.trim());
    return {
      tasks: output.tasks.map((/** @type {{ name: string, enabled: unknown }} */ task) => ({
        name: task.name.replace(/S-\d+(?:-\d+)+/g, '[Windows SID]'),
        enabled: task.enabled,
      })),
      services: output.services,
    };
  } catch {
    return null;
  }
}

async function doctor() {
  const { apps, ports, go2rtc } = await loadRegistry();
  const [rows, startup] = await Promise.all([listeners(), autostart()]);
  const live = /** @type {StatusReply | null} */ (
    await token()
      .then(value => rpc(pipe, value, 'status', [], 4500))
      .catch(() => null)
  );
  const diagnostics = await Promise.all(
    Object.keys(apps).map(async id => {
      const app = apps[id];
      if (!app) throw new Error('Unknown component');
      const details = live?.apps.find(entry => entry.id === id);
      const current = await state(id).catch(() => undefined);
      const installed = current ? await release(codeDir(id, current.active.buildId), id).catch(() => null) : null;
      const launchable = current ? installed?.buildId === current.active.buildId : null;
      let database;
      try {
        database = (current ? installed && requireDataSchema(app, installed) : dataLayout(app, 1))?.database;
      } catch {
        database = undefined;
      }
      let sqlite = null;
      const legacy = await legacySource(id);
      if (database) {
        const roots = current ? [generation(id, current.active.generation)] : legacy;
        sqlite = await Promise.all(
          roots.map(async folder => {
            const file = join(folder, database);
            if (!(await exists(file))) return { present: false, integrity: null };
            try {
              return { present: true, integrity: databaseOk(file) };
            } catch {
              return { present: true, integrity: false };
            }
          }),
        );
      }
      const listening = rows.filter(row => row.protocol === 'TCP' && row.port === ports[id]);
      return {
        id,
        port: ports[id],
        state:
          current === undefined
            ? 'invalid'
            : details?.status || (listening.length ? 'unmanagedListener' : current?.desired || 'missing'),
        releaseVerified: launchable,
        sqlite,
        legacyLocations: legacy.length,
        listeners: listening.map(row => ({ loopback: row.loopback, processId: row.pid })),
      };
    }),
  );
  const ffprobe = await exec(await ffprobePath(), ['-version'], { windowsHide: true, timeout: 4000 }).then(
    () => true,
    () => false,
  );
  return {
    apiVersion: 1,
    supervisor: Boolean(live),
    components: diagnostics,
    go2rtc: {
      version: live?.apps.find(app => app.id === 'camera')?.dependency?.version ?? null,
      defaultVersion: go2rtc.version,
      port: ports.go2rtc,
      status: live?.apps.find(app => app.id === 'camera')?.dependency || null,
      listeners: rows
        .filter(row => [ports.go2rtc, ports.rtsp, ports.webrtc].includes(row.port))
        .map(row => ({ port: row.port, transport: row.protocol, loopback: row.loopback, processId: row.pid })),
    },
    startup,
    ffprobe,
    cluster: live?.cluster
      ? { mode: live.cluster.mode, state: live.cluster.state, lastSync: live.cluster.lastSync }
      : null,
    platform: await release(runtime, 'platform').then(
      () => 'verified',
      () => (process.env.HOMEHUB_REGISTRY ? 'source' : 'invalid'),
    ),
    backups: await fs.readdir(join(data, 'backups')).then(
      entries => entries.filter(name => /^[a-f0-9]{32}$/.test(name)).length,
      () => 0,
    ),
    dataWritable: await fs.access(data, constants.W_OK).then(
      () => true,
      () => false,
    ),
  };
}

try {
  let output;
  if (command === 'init') {
    await init();
    output = { initialized: true };
  } else if (command === 'doctor') output = await doctor();
  else if (command === 'events-offline') output = await events();
  else if (command === 'process-events') output = await processEvents();
  else if (command === 'faults') output = await faults();
  else if (command === 'log') output = await readActivity();
  else if (command === 'trace') output = await readActivity(args[0] ?? '');
  else if (command === 'url') {
    const { ports } = await loadRegistry();
    output = 'http://127.0.0.1:' + ports.hub + '/';
  } else if (command === 'verify-platform') {
    const value = await release(runtime, 'platform');
    output = { version: value.version, buildId: value.buildId };
  } else if (command === 'backup-export' || command === 'backup-import' || command === 'transfer-import') {
    if (args.length !== (command === 'backup-export' ? 2 : 1)) throw new Error('Invalid backup command arguments');
    const passphrase = await operatorSecret(16);
    try {
      output = await manageBackups(backups =>
        command === 'backup-export'
          ? backups.export(/** @type {string} */ (args[0]), /** @type {string} */ (args[1]), passphrase)
          : backups.import(/** @type {string} */ (args[0]), passphrase, command === 'transfer-import'),
      );
    } catch (error) {
      if (failureDetails(error).code === 'ENOENT')
        throw new Error('The backup or destination path is unavailable', { cause: error });
      throw error;
    } finally {
      passphrase.fill(0);
    }
  } else if (command === 'cluster-pair') {
    if (args.length !== 1) throw new Error('Use Manage.cmd cluster-pair EMAIL');
    const password = await operatorSecret(1);
    try {
      output = await rpc(pipe, await token(), command, [...args, password.toString('utf8')], 90000);
    } finally {
      password.fill(0);
    }
  } else if (command === 'cluster-dreame-sync') {
    if (args.length !== 7) throw new Error('Invalid Dreame sync setup');
    const input = await operatorSecret(1);
    try {
      output = await rpc(pipe, await token(), command, [...args, input.toString('utf8')], 90000);
    } finally {
      input.fill(0);
    }
  } else if (command === 'cluster-dreame-stage') {
    const { stageDreame } = await import('./cluster/dreame-sync.mts');
    const input = await operatorSecret(1);
    try {
      output = await stageDreame(args, input.toString('utf8'));
    } finally {
      input.fill(0);
    }
  } else if (command === 'cluster-owner') {
    const { manageOwner } = await import('./cluster/owner.mts');
    const input = await operatorSecret(1, 8192);
    try {
      output = await manageOwner(args, JSON.parse(input.toString('utf8')));
    } finally {
      input.fill(0);
    }
  } else {
    const secret = await token();
    // open-target, like wait-hub, answers once the Hub is ready: the shortcut opens nothing before.
    if (
      command === 'wait' ||
      command === 'wait-hub' ||
      command === 'wait-exit' ||
      (command === 'open-target' && args.length === 0)
    ) {
      let failure;
      const until = Date.now() + (command === 'wait-exit' ? 20000 : 75000);
      while (Date.now() < until) {
        try {
          const result = await rpc(
            pipe,
            secret,
            command === 'wait-hub' ? 'status' : command === 'open-target' ? command : 'ping',
            [],
            2500,
          );
          if (command === 'wait') {
            output = result;
            break;
          }
          if (command === 'wait-hub' || command === 'open-target') {
            const hub =
              command === 'wait-hub'
                ? /** @type {StatusReply} */ (result).apps.find(item => item.id === 'hub')
                : undefined;
            const hubStatus = command === 'wait-hub' ? hub?.status : /** @type {{ hub?: string }} */ (result).hub;
            if (hubStatus === 'ready') {
              output = command === 'wait-hub' ? hub?.url : result;
              break;
            }
            if (hubStatus && ['missing', 'stopped', 'conflict'].includes(hubStatus)) {
              throw Object.assign(new Error('Hub is ' + hubStatus + '. Check Manage.cmd doctor.'), { hubState: true });
            }
          }
        } catch (error) {
          if (failureDetails(error).hubState) throw error;
          if (
            command === 'wait-exit' &&
            ['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(String(failureDetails(error).code))
          ) {
            output = { supervisor: false };
            break;
          }
          failure = error;
        }
        await delay(250);
      }
      if (!output) throw new Error('Timed out waiting for HomeHub: ' + command, { cause: failure });
    } else output = await rpc(pipe, secret, command ?? '', args);
  }
  console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (error) {
  const { code, message, errorId } = failureDetails(error);
  const reference = /^[a-f0-9]{32}$/.test(String(errorId ?? '')) ? ' Reference: ' + errorId : '';
  console.error((code === 'ENOENT' ? 'The HomeHub supervisor is unavailable.' : message) + reference);
  process.exitCode = 1;
}
