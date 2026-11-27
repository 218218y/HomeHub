import { constants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { codeDir, data, exists, ffprobePath, generation, pipe, registry as loadRegistry, runtime } from './paths.mjs';
import { release } from './integrity.mjs';
import { databaseOk, legacySource } from './data.mjs';
import { listeners } from './processes.mjs';
import { events, init, state, token } from './state.mjs';
import { rpc } from './rpc.mjs';
import { processEvents } from './diagnostics.mjs';

const exec = promisify(execFile);
const [command, ...args] = process.argv.slice(2);
const expectedLegacyNames = 'Camera Hub|Dreame(?: Web Control)?|Tadiran|Home Lighting|Switcher';

async function autostart() {
  const script = [
    "$ErrorActionPreference='Stop'",
    '$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -match ' + "'" + expectedLegacyNames + "'" +
      " -or $_.TaskName -like 'HomeHub *' } | ForEach-Object { @{ name=$_.TaskName; enabled=$_.State -ne 'Disabled' } })",
    "$services = @(Get-CimInstance Win32_Service | Where-Object { $_.Name -in 'TadiranClimate','HomeLighting' } " +
      '| Select-Object Name,State,StartMode)',
    '@{ tasks=$tasks; services=$services } | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 9000,
    });
    const output = JSON.parse(stdout.trim());
    return { tasks: output.tasks.map(task => ({
      name: task.name.replace(/S-\d+(?:-\d+)+/g, '[Windows SID]'), enabled: task.enabled,
    })), services: output.services };
  } catch { return null; }
}

async function doctor() {
  const { apps, ports, go2rtc } = await loadRegistry();
  const [rows, startup] = await Promise.all([listeners(), autostart()]);
  const live = await token().then(value => rpc(pipe, value, 'status', [], 4500)).catch(() => null);
  const diagnostics = await Promise.all(Object.keys(apps).map(async id => {
    const app = apps[id];
    const details = live?.apps.find(entry => entry.id === id);
    const current = await state(id).catch(() => undefined);
    const launchable = current ? await release(codeDir(id, current.active.buildId), id)
      .then(record => record.buildId === current.active.buildId, () => false) : null;
    let sqlite = null;
    const legacy = await legacySource(id);
    if (app.database) {
      const roots = current ? [generation(id, current.active.generation)] : legacy;
      sqlite = await Promise.all(roots.map(async folder => {
        const file = join(folder, app.database);
        if (!await exists(file)) return { present: false, integrity: null };
        try { return { present: true, integrity: databaseOk(file) }; }
        catch { return { present: true, integrity: false }; }
      }));
    }
    const listening = rows.filter(row => row.protocol === 'TCP' && row.port === ports[id]);
    return {
      id, port: ports[id], state: current === undefined ? 'invalid' : details?.status ||
        (listening.length ? 'unmanagedListener' : current?.desired || 'missing'),
      releaseVerified: launchable, sqlite, legacyLocations: legacy.length,
      listeners: listening.map(row => ({ loopback: row.address === '127.0.0.1', processId: row.pid })),
    };
  }));
  const ffprobe = await exec(await ffprobePath(), ['-version'], { windowsHide: true, timeout: 4000 })
    .then(() => true, () => false);
  return {
    apiVersion: 1, supervisor: Boolean(live), components: diagnostics,
    go2rtc: { version: go2rtc.version, port: ports.go2rtc,
      status: live?.apps.find(app => app.id === 'camera')?.dependency || null,
      listeners: rows.filter(row => [ports.go2rtc, ports.rtsp, ports.webrtc].includes(row.port))
        .map(row => ({ port: row.port, transport: row.protocol, loopback: row.address === '127.0.0.1', processId: row.pid })),
    },
    startup, ffprobe, platform: await release(runtime, 'platform').then(() => 'verified', () =>
      process.env.HOMEHUB_REGISTRY ? 'source' : 'invalid'),
    backups: await fs.readdir(join(data, 'backups')).then(entries => entries.filter(name => /^[a-f0-9]{32}$/.test(name)).length, () => 0),
    dataWritable: await fs.access(data, constants.W_OK).then(() => true, () => false),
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
  else if (command === 'url') {
    const { ports } = await loadRegistry();
    output = 'http://127.0.0.1:' + ports.hub + '/';
  } else if (command === 'verify-platform') {
    const value = await release(runtime, 'platform');
    output = { version: value.version, buildId: value.buildId };
  } else {
    const secret = await token();
    if (command === 'wait' || command === 'wait-hub' || command === 'wait-exit') {
      let failure;
      const until = Date.now() + (command === 'wait-exit' ? 20000 : 75000);
      while (Date.now() < until) {
        try {
          const result = await rpc(pipe, secret, command === 'wait-hub' ? 'status' : 'ping', [], 2500);
          if (command === 'wait') { output = result; break; }
          if (command === 'wait-hub') {
            const hub = result.apps.find(item => item.id === 'hub');
            if (hub?.status === 'ready') { output = hub.url; break; }
            if (['missing', 'stopped', 'conflict'].includes(hub?.status)) {
              throw Object.assign(new Error('Hub is ' + hub.status + '. Check Manage.cmd doctor.'), { hubState: true });
            }
          }
        } catch (error) {
          if (error.hubState) throw error;
          if (command === 'wait-exit' && ['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) {
            output = { supervisor: false }; break;
          }
          failure = error;
        }
        await delay(250);
      }
      if (!output) throw new Error('Timed out waiting for HomeHub: ' + command, { cause: failure });
    } else output = await rpc(pipe, secret, command, args);
  }
  console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (error) {
  console.error(error.code === 'ENOENT' ? 'The HomeHub supervisor is unavailable.' : error.message);
  process.exitCode = 1;
}
