import { execFileSync, spawn } from 'node:child_process';
import { watchFile, unwatchFile } from 'node:fs';
import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { describeComponents, descriptorPath, parseStartArgs, productionPorts, registryPath, root, workspaceKey } from './config.mjs';

const args = process.argv.slice(2);
const command = args[0]?.toLowerCase();
if (command === 'plan') {
  const { selected, offset } = parseStartArgs(args.slice(1));
  const map = describeComponents(undefined, { offset, installedPorts: productionPorts() });
  console.log(JSON.stringify({ packages: [...new Set(selected.map(id => map[id].packageRoot))], workspaceKey }));
} else if (command === 'status' || command === 'stop') {
  if (args.length > 1 && !(command === 'status' && args.length === 2 && args[1] === '--json')) throw new Error('Use status [--json] or stop.');
  const { runControl } = await import('./control.mjs');
  const result = await runControl(command);
  if (command === 'status') {
    if (args.includes('--json')) console.log(JSON.stringify(result ?? { phase: 'stopped' }));
    else if (!result) console.log('No active DEV session for this workspace.');
    else {
      console.log(`HomeHub DEV ${result.mode.toUpperCase()} ${result.phase} (PID ${result.pid})`);
      for (const c of result.components) console.log(`${c.id.padEnd(9)} ${c.phase.padEnd(9)} ${c.url}`);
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
  const { openControl } = await import('./control.mjs');
  const ready = new Map();
  let phase = 'starting', startup, shutdown;
  const started = new Date(Date.now() - process.uptime() * 1000).toISOString();
  const git = (...args) => {
    try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return null; }
  };
  const revision = git('rev-parse', 'HEAD'), changes = git('status', '--porcelain');
  const status = () => ({ schema: 1, sessionId: control.id, workspace: root, workspaceKey, mode, phase,
    pid: process.pid, started, executable: process.execPath, owner: userInfo().username, revision, dirty: changes === null ? null : Boolean(changes),
    components: selected.map(id => ({ id, port: map[id].port, url: map[id].origin + map[id].page, phase: ready.has(id) ? 'ready' : phase })) });
  async function stop() {
    if (!shutdown) {
      phase = 'stopping';
      shutdown = (async () => {
        await startup.catch(() => {});
        const results = await Promise.allSettled([...ready.values()].map(server => server.close()));
        ready.clear();
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'DEV listeners failed to close.');
        phase = 'stopped';
        return { sessionId: control.id, phase };
      })();
    }
    return shutdown;
  }
  const control = await openControl(status, async () => {
    try { return await stop(); } finally { setImmediate(onStop); }
  });
  let finished;
  const finish = () => finished ??= (async () => {
    try { await stop(); } finally { for (const path of inputs) unwatchFile(path, registryChanged); await control.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
  // Start shutdown after the authenticated stop has scheduled its response.
  const onStop = () => { void finish(); };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
  const inputs = [registryPath, descriptorPath];
  function registryChanged() {
    console.error('The DEV registry changed. Restart Dev.cmd to load the updated configuration.');
    onStop();
  }
  for (const path of inputs) watchFile(path, { interval: 250 }, registryChanged);
  startup = (async () => {
    const { startComponent } = await import('./server.mjs');
    for (const id of selected) {
      if (phase === 'stopping') return;
      ready.set(id, await startComponent(map[id], selected, map));
      console.log(`${id.padEnd(9)} ${map[id].origin + map[id].page}`);
    }
    if (phase === 'stopping') return;
    phase = 'ready';
    console.log('\nDEV MOCK · Save source files to reload. Ctrl+C to stop.');
    if (!noBrowser && process.platform === 'win32') {
      const first = selected.length === 2 ? map[selected[1]] : map.hub;
      const child = spawn('explorer.exe', [first.origin + first.page], { stdio: 'ignore', windowsHide: true });
      child.on('error', () => console.log('Open the address above in your browser.'));
      child.unref();
    }
  })();
  startup.catch(error => { console.error(error); process.exitCode = 1; onStop(); });
}
