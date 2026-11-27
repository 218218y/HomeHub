import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { exists, ffprobePath, install, local, pipe } from './paths.mjs';
import { sha256 } from './integrity.mjs';
import { ensureCameraConfig } from './data.mjs';
import { switcherRuntime } from './switcher-runtime.mjs';
import { observeProcess } from './diagnostics.mjs';

const exec = promisify(execFile);

export async function listeners() {
  const { stdout } = await exec('netstat.exe', ['-ano'], { windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split(/\r?\n/).flatMap(line => {
    const [protocol, address, remote, status, pid] = line.trim().split(/\s+/);
    if ((protocol !== 'TCP' || status !== 'LISTENING') && protocol !== 'UDP') return [];
    const number = Number(protocol === 'TCP' ? pid : status);
    const split = address.lastIndexOf(':');
    return [{ protocol, address: address.slice(0, split), port: Number(address.slice(split + 1)), pid: number }];
  });
}

function usedPorts(id, ports, rows) {
  return rows.filter(row => (row.protocol === 'TCP' && row.port === ports[id]) ||
    (id === 'camera' && ((row.protocol === 'TCP' && [ports.go2rtc, ports.rtsp].includes(row.port)) ||
      row.port === ports.webrtc)));
}

export async function assertFree(id, ports) {
  if (usedPorts(id, ports, await listeners()).length) throw new Error('Port conflict');
}

export async function probe(port, route) {
  const response = await fetch(local(port) + route, {
    signal: AbortSignal.timeout(3500),
    redirect: 'error',
  });
  const json = await response.json();
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid health response');
  return { ok: response.ok, json };
}

export const alive = child => child?.pid && child.exitCode === null && child.signalCode === null;
function launch(executable, args, env, cwd, id, buildId, preflight) {
  const child = spawn(executable, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.on('error', error => { child.launchError = error.code; });
  observeProcess(child, id, buildId, preflight);
  return child;
}

async function engineExecutable(spec, releaseDir) {
  const managed = join(install, 'tools', 'go2rtc', spec.sha256, spec.entry);
  const executable = spec.executable || managed;
  if (!spec.executable && !await exists(managed)) {
    const temporary = managed + '.' + crypto.randomUUID() + '.tmp';
    await fs.mkdir(dirname(managed), { recursive: true });
    try {
      await fs.copyFile(join(releaseDir, spec.entry), temporary);
      if (await sha256(temporary) !== spec.sha256) throw new Error('Engine digest differs from the pinned release');
      await fs.rename(temporary, managed);
    } finally { await fs.rm(temporary, { force: true }); }
  }
  if (await sha256(executable) !== spec.sha256) throw new Error('Engine digest differs from the pinned release');
  return executable;
}

export async function stopGroup(id, group) {
  if (!group) return;
  const children = [group.app, group.engine].filter(Boolean);
  let forced = false;
  try {
    if (alive(group.app) && (group.stopFile || id === 'switcher')) {
      await fs.writeFile(group.stopFile || join(group.dataDir, 'stop'), String(group.app.pid), 'ascii');
      const until = Date.now() + (id === 'switcher' ? 28000 : 18000);
      while (alive(group.app) && Date.now() < until) await delay(100);
    }
  } finally {
    forced = Boolean(alive(group.app));
    for (const child of children) if (alive(child)) child.kill();
    const timeout = Date.now() + 7000;
    while (children.some(alive) && Date.now() < timeout) await delay(100);
    if (children.some(alive)) throw new Error('Owned process did not exit');
    if (group.stopFile) await fs.rm(group.stopFile, { force: true });
  }
  return { forced };
}

export async function startGroup(id, registry, release, directory, dataDir, hubToken, preflight) {
  const { apps, ports, go2rtc } = registry;
  await assertFree(id, ports);
  const spec = apps[id];
  const group = { dataDir, release, offline: preflight && release.offlinePreflight === 1 };
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.HOMEHUB_TOKEN;
  delete env.HOMEHUB_STOP_FILE;
  delete env.HOMEHUB_PREFLIGHT;
  delete env.HOMEHUB_SWITCHER_TEST;
  if (group.offline) env.HOMEHUB_PREFLIGHT = '1';
  if (release.gracefulStop === 1 && id !== 'switcher') {
    group.stopFile = join(dataDir, '.stop-' + crypto.randomUUID());
    env.HOMEHUB_STOP_FILE = group.stopFile;
  }
  const port = String(ports[id]);
  if (id === 'switcher' && !preflight) {
    directory = await switcherRuntime(directory, release);
    if (process.env.HOMEHUB_TEST_LOCAL_ONLY === '1') env.HOMEHUB_SWITCHER_TEST = '1';
  }
  const entry = join(directory, spec.entry);
  let args = [];
  if (spec.adapter === 'node') args = [entry];
  if (id === 'camera') {
    const executable = await engineExecutable(go2rtc, directory);
    const { config, localConfig } = await ensureCameraConfig(dataDir, ports);
    Object.assign(env, {
      CAMERA_DATA_DIR: dataDir, CAMERA_HUB_PORT: port, CAMERA_GO2RTC_CONFIG: config,
      CAMERA_GO2RTC_PORT: String(ports.go2rtc), HOMEHUB_PORT: String(ports.hub),
      CAMERA_FFPROBE: await ffprobePath(),
    });
    // Use only the loopback listener config in preflight. The copied YAML is read
    // by the offline inventory validator, separate from the running go2rtc engine.
    const engineArgs = group.offline ? ['-c', localConfig] : ['-c', config, '-c', localConfig];
    group.engine = launch(executable, engineArgs, env, dataDir, 'go2rtc', release.buildId, preflight);
  } else if (id === 'dreame') {
    Object.assign(env, { DREAME_PORT: port, DREAME_DATA_DIR: dataDir, DREAME_WEB_DIR: join(directory, 'dist') });
  } else if (id === 'hub') {
    Object.assign(env, {
      HOMEHUB_PORT: port, HOMEHUB_CAMERA_PORT: String(ports.camera), HOMEHUB_PIPE: pipe,
      HOMEHUB_WEB_TOKEN: preflight ? '' : hubToken, HOMEHUB_APP_PORTS: JSON.stringify({
        dreame: ports.dreame, climate: ports.climate, lighting: ports.lighting, switcher: ports.switcher,
      }),
    });
  } else {
    args = ['--port', port, '--data', id === 'lighting' ? join(dataDir, spec.database) : dataDir];
    if (id === 'switcher' && preflight) args.push('--homehub-preflight');
  }
  env.HOMEHUB_RELEASE_VERSION = release.version;
  group.app = launch(spec.adapter === 'node' ? process.execPath : entry, args, env, directory, id, release.buildId, preflight);
  return group;
}

export async function health(id, registry, group, rows) {
  const { apps, ports, go2rtc } = registry;
  const spec = apps[id];
  const appListeners = rows.filter(row => row.protocol === 'TCP' && row.port === ports[id]);
  const appOwned = appListeners.length === 1 && appListeners[0].pid === group.app.pid &&
    appListeners[0].address === '127.0.0.1';
  if (!appOwned) return { live: false, ready: false, reason: 'listenerNotOwned' };
  let engine = null;
  let engineFailure = 'engineListenerNotOwned';
  if (id === 'camera') {
    const engineBindings = usedPorts(id, ports, rows).filter(row => row.port !== ports.camera);
    if (engineBindings.some(row => row.protocol === 'TCP' && row.port === ports.go2rtc) &&
        engineBindings.every(row => row.pid === group.engine.pid && row.address === '127.0.0.1')) {
      const result = await probe(ports.go2rtc, '/api').catch(() => null);
      engine = Boolean(result?.ok && typeof result.json.version === 'string' &&
        result.json.version.replace(/^v/, '') === go2rtc.version);
      engineFailure = 'engineUnresponsive';
    } else {
      engine = false;
    }
  }
  if (engine === false) return { live: false, ready: false, reason: engineFailure, engine };
  if (spec.liveness) {
    const result = await probe(ports[id], spec.liveness).catch(() => null);
    if (!result?.ok || result.json.service !== spec.service) {
      return { live: false, ready: false, reason: 'appUnresponsive', engine };
    }
  }
  const result = await probe(ports[id], spec.health).catch(() => null);
  if (!result) return { live: Boolean(spec.liveness), ready: false, reason: 'healthUnavailable', engine };
  const { ok, json } = result;
  if (json.service !== spec.service || json.version !== group.release.version ||
      (Object.hasOwn(json, 'processId') && json.processId !== group.app.pid) ||
      (group.offline && json.preflight !== true)) {
    return { live: false, ready: false, reason: 'healthIdentityMismatch', engine };
  }
  const ready = ok && (!spec.ready || json[spec.ready] === true);
  return { live: true, ready, reason: ready ? null : 'notReady', engine };
}

export async function waitHealthy(id, registry, group) {
  const timeout = Date.now() + 30000;
  let reason = 'startupTimeout';
  while (Date.now() < timeout && alive(group.app) && (id !== 'camera' || alive(group.engine))) {
    const result = await health(id, registry, group, await listeners()).catch(() => null);
    if (result?.ready) return;
    if (result?.reason) reason = result.reason;
    await delay(350);
  }
  throw new Error(group.app.launchError || (alive(group.app) ? reason : 'processExited'));
}

export async function verifyStable(id, registry, group) {
  for (let check = 0; check < 3; check++) {
    await delay(2500);
    if (!alive(group.app) || (id === 'camera' && !alive(group.engine))) throw new Error('processExited');
    const result = await health(id, registry, group, await listeners());
    if (!result.ready) throw new Error(result.reason);
  }
}

export async function isolatedRegistry(registry, id) {
  const ports = { ...registry.ports };
  const keys = id === 'camera' ? ['camera', 'go2rtc', 'rtsp', 'webrtc'] : [id];
  const servers = [];
  try {
    for (const key of keys) {
      const server = createServer();
      servers.push(server);
      ports[key] = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      });
    }
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
  return { ...registry, ports };
}
