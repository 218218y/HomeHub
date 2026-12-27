import { spawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { data, exists, ffprobePath, install, local, pipe, runtime } from './paths.mts';
import { sha256 } from './integrity.mts';
import { ensureCameraConfig } from './data.mts';
import { switcherRuntime } from './switcher-runtime.mts';
import type { Activity } from './activity-log.mts';
import { expectExit, observeProcess } from './diagnostics.mts';
import { applicationHealth, portOwnership } from './health-monitor.mts';
import { parsePortListeners, PortReader } from './port-reader.mts';
import { requireDataSchema } from './data-schema.mts';
import type { HealthObservation, PortListener } from './health-monitor.mts';
import type { ReleaseIdentity } from './release-contract.mts';
import type { ComponentId, Engine, Registry } from './runtime-contract.mts';
import { cameraEnginePin, componentPort, componentSpec } from './runtime-contract.mts';

const exec = promisify(execFile);
let readingPorts: Promise<PortListener[]> | null;
let portReader: PortReader | undefined;

// Only the long-running supervisor keeps the private helper alive. Standalone
// operator commands retain the existing one-shot executable contract.
let reportActivity: (id: ComponentId | 'go2rtc', entry: Activity) => void = () => {};
/** Where the lines that the applications write about their actions go. */
export function onActivity(report: typeof reportActivity) {
  reportActivity = report;
}

export function enablePortReader() {
  portReader ??= new PortReader(join(runtime, 'HomeHub-Job.exe'));
}

export function closePortReader() {
  portReader?.close();
}

type ManagedProcess = ChildProcess & { launchError?: string };
export type Group = {
  app: ManagedProcess;
  engine?: ManagedProcess;
  engineVersion?: string;
  startEngine?: () => Promise<void>;
  engineRetryAt?: number;
  engineMisses?: number;
  engineStartFailure?: string;
  dataDir: string;
  release: ReleaseIdentity;
  offline: boolean;
  stopFile?: string;
  dreameReplicaToken?: string;
};

export function listeners() {
  if (portReader) return portReader.read();
  readingPorts ??= exec(join(runtime, 'HomeHub-Job.exe'), ['--ports'], {
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 8 * 1024 * 1024,
  })
    .then(({ stdout }) => parsePortListeners(stdout))
    .finally(() => {
      readingPorts = null;
    });
  return readingPorts;
}

function usedPorts(id: ComponentId, ports: Registry['ports'], rows: readonly PortListener[]) {
  return rows.filter(
    row =>
      (row.protocol === 'TCP' && row.port === ports[id]) ||
      (id === 'camera' &&
        ((row.protocol === 'TCP' && [ports.go2rtc, ports.rtsp].includes(row.port)) || row.port === ports.webrtc)),
  );
}

export async function assertFree(id: ComponentId, ports: Registry['ports']) {
  if (usedPorts(id, ports, await listeners()).length) throw new Error('Port conflict');
}

export async function probe(port: number, route: string) {
  const response = await fetch(local(port) + route, {
    signal: AbortSignal.timeout(3500),
    redirect: 'error',
  });
  const json: unknown = await response.json();
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('Invalid health response');
  return { ok: response.ok, json: json as Record<string, unknown> };
}

export const alive = (child: ManagedProcess | undefined): child is ManagedProcess =>
  Boolean(child?.pid && child.exitCode === null && child.signalCode === null);
function launch(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  id: ComponentId | 'go2rtc',
  buildId: string,
  preflight: boolean,
) {
  const child: ManagedProcess = spawn(executable, args, {
    env,
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code) child.launchError = error.code;
  });
  observeProcess(child, id, buildId, preflight, entry => reportActivity(id, entry));
  return child;
}

async function engineExecutable(spec: Engine, releaseDir: string) {
  const source = join(releaseDir, spec.entry);
  const pin = cameraEnginePin(spec, await sha256(source));
  if (spec.executable) {
    const override = cameraEnginePin(spec, await sha256(spec.executable));
    if (override.sha256 === pin.sha256) return { path: spec.executable, pin };
  }
  const managed = join(install, 'tools', 'go2rtc', pin.sha256, spec.entry);
  if (!(await exists(managed))) {
    const temporary = managed + '.' + crypto.randomUUID() + '.tmp';
    await fs.mkdir(dirname(managed), { recursive: true });
    try {
      await fs.copyFile(source, temporary);
      if ((await sha256(temporary)) !== pin.sha256) throw new Error('Engine digest differs from the pinned release');
      await fs.rename(temporary, managed);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  if ((await sha256(managed)) !== pin.sha256) throw new Error('Engine digest differs from the pinned release');
  return { path: managed, pin };
}

export async function attemptCameraEngine(
  group: Pick<Group, 'startEngine' | 'engineRetryAt' | 'engineStartFailure'>,
  strict: boolean,
) {
  try {
    await group.startEngine?.();
    delete group.engineStartFailure;
  } catch (error) {
    if (strict) throw error;
    group.engineStartFailure =
      error instanceof Error && 'code' in error && error.code === 'ENOENT'
        ? 'engineBinaryMissing'
        : 'engineStartFailed';
    group.engineRetryAt = Date.now() + 30000;
  }
}

export async function stopGroup(id: ComponentId, group: Group | undefined) {
  if (!group) return;
  const children = [group.app, group.engine].filter(Boolean);
  let forced;
  try {
    if (alive(group.app) && (group.stopFile || id === 'switcher')) {
      await fs.writeFile(group.stopFile || join(group.dataDir, 'stop'), String(group.app.pid), 'ascii');
      const until = Date.now() + (id === 'switcher' ? 28000 : 18000);
      while (alive(group.app) && Date.now() < until) await delay(100);
    }
  } finally {
    forced = Boolean(alive(group.app));
    // An application that is still running did not answer. The video engine is never asked.
    if (alive(group.app)) group.app.kill();
    if (alive(group.engine)) {
      expectExit(group.engine);
      group.engine.kill();
    }
    const timeout = Date.now() + 7000;
    while (children.some(alive) && Date.now() < timeout) await delay(100);
    // eslint-disable-next-line no-unsafe-finally -- A process that is still running matters more than why it was not asked to stop.
    if (children.some(alive)) throw new Error('Owned process did not exit');
    if (group.stopFile) await fs.rm(group.stopFile, { force: true });
  }
  return { forced };
}

export async function startGroup(
  id: ComponentId,
  registry: Registry,
  release: ReleaseIdentity,
  directory: string,
  dataDir: string,
  hubToken: string,
  preflight: boolean,
): Promise<Group> {
  const { ports, go2rtc } = registry;
  await assertFree(id, ports);
  const spec = componentSpec(registry, id);
  const group: Omit<Group, 'app'> = { dataDir, release, offline: preflight && release.offlinePreflight === 1 };
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.HOMEHUB_TOKEN;
  delete env.HOMEHUB_STOP_FILE;
  delete env.HOMEHUB_PREFLIGHT;
  delete env.HOMEHUB_DREAME_REPLICA_TOKEN;
  delete env.HOMEHUB_CLUSTER_STATE;
  delete env.HOMEHUB_SWITCHER_TEST;
  env.HOMEHUB_LOG = '1';
  delete env.CAMERA_GO2RTC_FIREWALL_RULE;
  if (group.offline) env.HOMEHUB_PREFLIGHT = '1';
  if (release.gracefulStop === 1 && id !== 'switcher') {
    group.stopFile = join(dataDir, '.stop-' + crypto.randomUUID());
    env.HOMEHUB_STOP_FILE = group.stopFile;
  }
  const port = String(componentPort(registry, id));
  env.HOMEHUB_HOME_PORT = String(ports.hub);
  if (id === 'switcher' && !preflight) {
    directory = await switcherRuntime(directory, release);
    if (process.env.HOMEHUB_TEST_LOCAL_ONLY === '1') env.HOMEHUB_SWITCHER_TEST = '1';
  }
  const entry = join(directory, spec.entry);
  let args: string[] = [];
  if (spec.adapter === 'node') args = [entry];
  if (id === 'camera') {
    const { config, localConfig } = await ensureCameraConfig(dataDir, ports);
    Object.assign(env, {
      CAMERA_DATA_DIR: dataDir,
      CAMERA_HUB_PORT: port,
      CAMERA_GO2RTC_CONFIG: config,
      CAMERA_GO2RTC_PORT: String(ports.go2rtc),
      HOMEHUB_PORT: String(ports.hub),
      CAMERA_FFPROBE: await ffprobePath(),
      CAMERA_LIVE_RECORDING_DIRECTORY: env.CAMERA_LIVE_RECORDING_DIRECTORY || join(data, 'media', 'camera'),
    });
    // Use only the loopback listener config in preflight. The copied YAML is read
    // by the offline inventory validator, separate from the running go2rtc engine.
    const engineArgs = group.offline ? ['-c', localConfig] : ['-c', config, '-c', localConfig];
    group.startEngine = async () => {
      const executable = await engineExecutable(go2rtc, directory);
      group.engineVersion = executable.pin.version;
      if (executable.path !== go2rtc.executable) {
        env.CAMERA_GO2RTC_FIREWALL_RULE = 'HomeHub-go2rtc-private-udp-' + executable.pin.sha256.slice(0, 12);
      }
      group.engine = launch(executable.path, engineArgs, env, dataDir, 'go2rtc', release.buildId, preflight);
    };
    await attemptCameraEngine(group, preflight);
  } else if (id === 'dreame') {
    Object.assign(env, { DREAME_PORT: port, DREAME_DATA_DIR: dataDir, DREAME_WEB_DIR: join(directory, 'dist') });
    if (!preflight) {
      group.dreameReplicaToken = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
      env.HOMEHUB_DREAME_REPLICA_TOKEN = group.dreameReplicaToken;
    }
  } else if (id === 'hub') {
    Object.assign(env, {
      HOMEHUB_PORT: port,
      HOMEHUB_CAMERA_PORT: String(ports.camera),
      HOMEHUB_PIPE: pipe,
      HOMEHUB_WEB_TOKEN: preflight ? '' : hubToken,
      HOMEHUB_APP_PORTS: JSON.stringify(ports),
    });
  } else {
    if ((id === 'climate' || id === 'lighting') && !preflight) env.HOMEHUB_CLUSTER_STATE = join(data, 'state');
    let location = dataDir;
    if (id === 'lighting') {
      const database = requireDataSchema(spec, release).database;
      if (!database) throw new Error('Missing Lighting database declaration');
      location = join(dataDir, database);
    }
    args.push('--port', port, '--data', location);
    if (id === 'switcher' && preflight) args.push('--homehub-preflight');
  }
  env.HOMEHUB_RELEASE_VERSION = release.version;
  const app = launch(
    spec.adapter === 'node' ? process.execPath : entry,
    args,
    env,
    directory,
    id,
    release.buildId,
    preflight,
  );
  return Object.assign(group, { app });
}

/** The Dreame engine stops a moving robot when its supervisor is gone. */
export async function heartbeat(id: ComponentId, group: Group) {
  if (id !== 'dreame') return;
  await fs.writeFile(join(group.dataDir, 'supervisor-heartbeat'), group.app.pid + ' ' + Date.now() + '\n');
}

export async function recoverCameraEngine(
  registry: Registry,
  group: Group,
  rows: readonly PortListener[],
  observation: HealthObservation,
) {
  if (!group.startEngine || observation.engine == null) return;
  group.engineMisses = observation.engine ? 0 : (group.engineMisses ?? 0) + 1;
  const bindings = usedPorts('camera', registry.ports, rows).filter(row => row.port !== registry.ports.camera);
  if (bindings.some(row => row.pid !== group.engine?.pid || !row.loopback)) return;
  if (alive(group.engine)) {
    if (group.engineMisses >= 3 && Date.now() >= (group.engineRetryAt ?? 0)) group.engine.kill();
    return;
  }
  if (bindings.length || Date.now() < (group.engineRetryAt ?? 0)) return;
  group.engineMisses = 0;
  group.engineRetryAt = Date.now() + 30000;
  await attemptCameraEngine(group, false);
}

export async function health(
  id: ComponentId,
  registry: Registry,
  group: Group,
  rows: readonly PortListener[],
): Promise<HealthObservation> {
  const { ports } = registry;
  const spec = componentSpec(registry, id);
  const port = componentPort(registry, id);
  if (portOwnership(rows, port, group.app.pid ?? null) !== 'owned')
    return { live: false, ready: false, reason: 'listenerNotOwned' };
  let engine: boolean | null = null;
  let engineFailure = 'engineListenerNotOwned';
  let foreignEngineBinding = false;
  if (id === 'camera') {
    const engineBindings = usedPorts(id, ports, rows).filter(row => row.port !== ports.camera);
    foreignEngineBinding = engineBindings.some(row => row.pid !== group.engine?.pid || !row.loopback);
    if (!foreignEngineBinding && engineBindings.some(row => row.protocol === 'TCP' && row.port === ports.go2rtc)) {
      const result = await probe(ports.go2rtc, '/api').catch(() => null);
      engine = Boolean(
        result?.ok &&
        typeof result.json.version === 'string' &&
        result.json.version.replace(/^v/, '') === group.engineVersion,
      );
      engineFailure = 'engineUnresponsive';
    } else {
      engine = false;
      if (!foreignEngineBinding && !engineBindings.length) {
        engineFailure = group.engineStartFailure ?? (group.engine?.launchError ? 'engineStartFailed' : engineFailure);
      }
    }
  }
  if (engine === false && group.offline) return { live: false, ready: false, reason: engineFailure, engine };
  if (spec.liveness) {
    const result = await probe(port, spec.liveness).catch(() => null);
    if (!result?.ok || result.json.service !== spec.service) {
      return { live: false, ready: false, reason: 'appUnresponsive', engine };
    }
  }
  const result = await probe(port, spec.health).catch(() => null);
  if (!result) return { live: Boolean(spec.liveness), ready: false, reason: 'healthUnavailable', engine };
  const catalog = result.json.go2rtc;
  if (
    engine === true &&
    catalog &&
    typeof catalog === 'object' &&
    'streamsReadable' in catalog &&
    catalog.streamsReadable === false
  ) {
    engine = false;
    engineFailure = 'engineCatalogUnavailable';
  }
  const app = applicationHealth(
    id,
    {
      service: spec.service,
      version: group.release.version,
      processId: group.app.pid,
      offline: group.offline === true,
      readyField: spec.ready,
    },
    result,
    engine,
  );
  if (engine === false && app.live)
    return {
      ...app,
      ready: !foreignEngineBinding && app.ready && result.json.independentNative === true,
      degraded: true,
      reason: engineFailure,
    };
  return app;
}

export async function waitHealthy(id: ComponentId, registry: Registry, group: Group) {
  const timeout = Date.now() + 30000;
  let reason = 'startupTimeout';
  while (Date.now() < timeout && alive(group.app) && (!group.offline || id !== 'camera' || alive(group.engine))) {
    const result = await health(id, registry, group, await listeners()).catch(() => null);
    if (result?.ready) return result;
    if (result?.reason) reason = result.reason;
    await delay(350);
  }
  throw new Error(group.app.launchError || (alive(group.app) ? reason : 'processExited'));
}

export async function verifyStable(id: ComponentId, registry: Registry, group: Group) {
  for (let check = 0; check < 3; check++) {
    await delay(2500);
    if (!alive(group.app) || (id === 'camera' && !alive(group.engine))) throw new Error('processExited');
    const result = await health(id, registry, group, await listeners());
    if (!result.ready || (id === 'camera' && result.engine !== true)) throw new Error(result.reason ?? 'notReady');
  }
}

export async function isolatedRegistry(registry: Registry, id: ComponentId): Promise<Registry> {
  const ports = { ...registry.ports };
  const keys = id === 'camera' ? (['camera', 'go2rtc', 'rtsp', 'webrtc'] as const) : [id];
  const servers = [];
  try {
    for (const key of keys) {
      const server = createServer();
      servers.push(server);
      ports[key] = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (address && typeof address === 'object') resolve(address.port);
          else reject(new Error('Could not reserve a TCP port'));
        });
      });
    }
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
  return { ...registry, ports };
}
