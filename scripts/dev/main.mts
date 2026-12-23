import { execFileSync, spawn } from 'node:child_process';
import { watchFile, unwatchFile } from 'node:fs';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  componentOf,
  describeComponents,
  descriptorPath,
  parseStartArgs,
  productionPorts,
  registryPath,
  root,
  workspaceKey,
} from './config.mts';
import type { LightingSandbox } from './lighting.mts';
import { ownedResources } from './resources.mts';
import type { ControlResult } from './control.mts';

const args = process.argv.slice(2);
const command = args[0]?.toLowerCase();
// Windows PowerShell 5.1 decodes native stdout using the active console code page.
// Keep this machine-readable channel ASCII while preserving Unicode in JSON.
function launcherJson(value: unknown) {
  console.log(
    JSON.stringify(value).replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')),
  );
}

if (command === 'python-home') {
  const [version, executable] = args.slice(1);
  if (!/^3\.14\.\d+$/.test(version ?? '') || !executable) throw new Error('Lighting Sandbox requires Python 3.14.');
  const { sandboxDirectory } = await import('./control.mts');
  const hash = createHash('sha256')
    .update(JSON.stringify([version, executable, process.platform, process.arch]))
    .update(await readFile(join(root, 'apps/lighting/requirements.txt')))
    .update(await readFile(join(root, 'shared/python/local_home/pyproject.toml')))
    .digest('hex');
  launcherJson({ directory: await sandboxDirectory('python-' + hash.slice(0, 24)) });
} else if (command === 'profile') {
  const [mode, component, id] = args.slice(1);
  if (component !== 'lighting' || args.length !== 4)
    throw new Error('Use Dev.cmd profile preview|import lighting BACKUP_ID.');
  const { stageLightingProfile } = await import('./lighting-profile.mts');
  console.log(JSON.stringify(await stageLightingProfile(id, mode, process.env.HOMEHUB_DEV_PYTHON), null, 2));
} else if (command === 'plan') {
  const { offset, mode } = parseStartArgs(args.slice(1));
  // Refuses a port that is taken before anything is installed or started.
  describeComponents(undefined, { offset, installedPorts: productionPorts() });
  launcherJson({ mode });
} else if (command === 'doctor') {
  const { selected, offset, mode } = parseStartArgs(args.slice(1));
  const map = describeComponents(undefined, { offset, installedPorts: productionPorts() });
  const { runControl } = await import('./control.mts');
  const active = await runControl('status');
  const owned = new Set(
    active?.components?.flatMap(component => [
      component.phase === 'ready' ? component.port : null,
      component.backend?.phase === 'ready' ? component.backend.port : null,
    ]) ?? [],
  );
  console.log('Node ' + process.version + ' · ' + root);
  for (const id of selected) {
    const { port, backendPort } = componentOf(map, id);
    const ports = [port, ...(mode === 'sandbox' && backendPort ? [backendPort] : [])];
    for (const port of ports) {
      const state = owned.has(port)
        ? 'active DEV'
        : await new Promise<string>(resolve => {
            const probe = createServer();
            probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
            probe.listen(port, '127.0.0.1', () => probe.close(() => resolve('available')));
          });
      console.log(id.padEnd(9) + ' ' + port + ' ' + state);
      if (!['active DEV', 'available'].includes(state)) process.exitCode = 1;
    }
  }
} else if (command === 'recover') {
  if (args.length !== 1) throw new Error('Use recover.');
  const { openControl } = await import('./control.mts');
  const refuse = () => Promise.reject(new Error('DEV is recovering.'));
  const control = await openControl({ status: () => ({ phase: 'recovering' }), stop: refuse, snapshot: refuse });
  await control.close();
  console.log('HomeHub DEV cleared stale local session metadata.');
} else if (command === 'snapshot') {
  if (args.length !== 2 || args[1] !== 'lighting') throw new Error('Use snapshot lighting.');
  const { runControl } = await import('./control.mts');
  const result = await runControl('snapshot/lighting');
  if (!result) throw new Error('Start Lighting Sandbox before making a snapshot.');
  console.log(result.path);
} else if (command === 'status' || command === 'stop') {
  if (args.length > 1 && !(command === 'status' && args.length === 2 && args[1] === '--json'))
    throw new Error('Use status [--json] or stop.');
  const { runControl } = await import('./control.mts');
  const result = await runControl(command);
  if (command === 'status') {
    if (args.includes('--json')) console.log(JSON.stringify(result ?? { phase: 'stopped' }));
    else if (!result) console.log('No active DEV session for this workspace.');
    else if (result.reason === 'controlUnavailable')
      console.log('DEV recovery required. Use Dev.cmd recover to check the recorded ports.');
    else {
      console.log(`HomeHub DEV ${(result.mode ?? '').toUpperCase()} ${result.phase} (PID ${result.pid})`);
      for (const c of result.components ?? [])
        console.log(`${c.id.padEnd(9)} ${c.mode.padEnd(8)} ${(c.backend?.phase ?? c.phase).padEnd(10)} ${c.url}`);
    }
  } else {
    if (!result) throw new Error('No active DEV session for this workspace.');
    const deadline = Date.now() + 5000;
    let current;
    do {
      current = await runControl('status');
      if (current?.sessionId !== result.sessionId) break;
      await delay(50);
    } while (Date.now() < deadline);
    if (current?.sessionId === result.sessionId) throw new Error('DEV manager did not release its control endpoint.');
    console.log('HomeHub DEV stopped.');
  }
} else {
  const { selected, offset, mode, noBrowser } = parseStartArgs(args);
  const map = describeComponents(undefined, { offset, installedPorts: productionPorts() });
  const { openControl } = await import('./control.mts');
  const resources = ownedResources();
  let sandbox: LightingSandbox | undefined;
  let phase: string = 'starting';
  let startup: Promise<void> | undefined = undefined;
  let shutdown: Promise<ControlResult> | undefined;
  const started = new Date(Date.now() - process.uptime() * 1000).toISOString();
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return null;
    }
  };
  const revision = git('rev-parse', 'HEAD'),
    changes = git('status', '--porcelain');
  const listening = new Set<string>();
  const status = () => {
    const backend = sandbox?.snapshot();
    const unavailable = phase === 'ready' && backend && backend.phase !== 'ready';
    return {
      schema: 1,
      sessionId: control.id,
      workspace: root,
      workspaceKey,
      mode,
      phase: unavailable ? 'degraded' : phase,
      pid: process.pid,
      started,
      executable: process.execPath,
      owner: userInfo().username,
      revision,
      dirty: changes === null ? null : Boolean(changes),
      ...(phase === 'recovery-required' && { pending: resources.pending() }),
      components: selected.map(id => ({
        id,
        port: componentOf(map, id).port,
        url: componentOf(map, id).origin + componentOf(map, id).page,
        mode: id === 'lighting' && mode === 'sandbox' ? 'sandbox' : 'mock',
        phase:
          phase === 'stopping' || phase === 'recovery-required'
            ? phase
            : id === 'lighting' && unavailable
              ? backend.phase
              : listening.has(id)
                ? 'ready'
                : phase,
        ...(id === 'lighting' && backend ? { backend } : {}),
      })),
    };
  };
  async function stop(): Promise<ControlResult> {
    if (phase === 'stopped') return { sessionId: control.id, phase };
    if (!shutdown) {
      phase = 'stopping';
      shutdown = (async () => {
        await startup?.catch(() => {});
        await resources.close();
        phase = 'stopped';
        return { sessionId: control.id, phase };
      })()
        .catch(error => {
          phase = 'recovery-required';
          throw error;
        })
        .finally(() => {
          shutdown = undefined;
        });
    }
    return shutdown;
  }
  const control = await openControl({
    status,
    ports: selected.flatMap(id => {
      const { port, backendPort } = componentOf(map, id);
      return [port, ...(mode === 'sandbox' && backendPort ? [backendPort] : [])];
    }),
    async stop() {
      const result = await stop();
      setImmediate(onStop);
      return result;
    },
    async snapshot() {
      if (!sandbox || phase !== 'ready') throw new Error('Start Lighting Sandbox before making a snapshot.');
      return sandbox.saveSnapshot();
    },
  });
  let finished: Promise<void> | undefined;
  const finish = () =>
    (finished ??= (async () => {
      for (const path of inputs) unwatchFile(path, registryChanged);
      await stop();
      await control.close();
    })()
      .catch(error => {
        console.error(error);
        process.exitCode = 1;
      })
      .finally(() => {
        finished = undefined;
      }));
  // Start shutdown after the authenticated stop has scheduled its response.
  const onStop = () => {
    void finish();
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  const inputs = [registryPath, descriptorPath];
  function registryChanged() {
    console.error('The DEV registry changed. Restart Dev.cmd to load the updated configuration.');
    onStop();
  }
  for (const path of inputs) watchFile(path, { interval: 250 }, registryChanged);
  startup = (async () => {
    const { startComponent } = await import('./server.mts');
    for (const id of selected) {
      const component = componentOf(map, id);
      if (phase === 'stopping') return;
      if (id === 'lighting' && mode === 'sandbox') {
        const { startLightingSandbox } = await import('./lighting.mts');
        sandbox = await startLightingSandbox(component, process.env.HOMEHUB_DEV_PYTHON, {
          register: resource => resources.add(id + ' backend', resource),
        });
      }
      if (phase === 'stopping') return;
      await startComponent(component, selected, map, {
        ...(id === 'lighting' && sandbox ? { sandbox } : {}),
        register: resource => resources.add(id + ' frontend', resource),
        reportStatus(reported) {
          if (phase === 'stopping' || phase === 'recovery-required') return 'degraded';
          if (!listening.has(reported)) return 'starting';
          return reported === 'lighting' && sandbox && sandbox.snapshot().phase !== 'ready' ? 'degraded' : 'ready';
        },
      });
      listening.add(id);
      console.log(`${id.padEnd(9)} ${component.origin + component.page}`);
    }
    if (phase === 'stopping') return;
    phase = 'ready';
    console.log('\nDEV ' + mode.toUpperCase() + ' · Save source files to reload. Ctrl+C to stop.');
    if (!noBrowser && process.platform === 'win32') {
      const first = componentOf(map, (selected.length === 2 && selected[1]) || 'hub');
      const child = spawn('explorer.exe', [first.origin + first.page], { stdio: 'ignore', windowsHide: true });
      child.on('error', () => console.log('Open the address above in your browser.'));
      child.unref();
    }
  })();
  startup.catch(error => {
    console.error(error);
    process.exitCode = 1;
    onStop();
  });
}
