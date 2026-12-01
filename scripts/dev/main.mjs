import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { components, root, selectComponents } from './config.mjs';
const state = join(root,'.dev-state','session.json');
const args = process.argv.slice(2);
const hub = components.hub.origin;
const mode = args[0]?.toLowerCase();
async function getStatus(c) {
  try {
    const res = await fetch(c.origin+'/__homehub_dev/status',{signal:AbortSignal.timeout(1500),redirect:'error'});
    const data = await res.json();
    return res.ok && data.service === 'homehub-dev' && data.component === c.id ? data : null;
  } catch { return null; }
}
if (mode === 'status') {
  for (const c of Object.values(components)) { const status = await getStatus(c); console.log(`${c.id.padEnd(9)} ${status ? status.workspace === root ? 'DEV running' : 'DEV (other workspace)' : 'not detected'}  ${c.origin+c.page}`); }
} else if (mode === 'stop') {
  const session = JSON.parse(await readFile(state,'utf8').catch(()=>'{"key":null}'));
  const status = await getStatus(components.hub);
  if (!status || status.workspace !== root || !session.key) throw new Error('No active DEV session for this workspace.');
  const res = await fetch(hub+'/__homehub_dev/stop',{method:'POST',headers:{Origin:hub,'X-HomeHub-Dev-Key':session.key},signal:AbortSignal.timeout(3000)});
  if (!res.ok) throw new Error('DEV stop rejected; use Ctrl+C in the original window.');
  console.log('DEV stop requested.');
} else {
  const noBrowser = args.includes('--no-browser');
  const selected = selectComponents(args.filter(a=>a !== '--no-browser'));
  const { startComponent } = await import('./server.mjs');
  const key = randomBytes(32).toString('hex');
  const servers = [];
  let stopping = false, published = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await Promise.allSettled(servers.map(s=>s.close()));
    if (published) {
      try { const current = JSON.parse(await readFile(state,'utf8')); if (current.key === key) await unlink(state); } catch { /* already removed */ }
    }
    console.log('HomeHub DEV stopped.');
  }
  const controls = {
    status: component => ({ service:'homehub-dev', component, workspace:root, selected, mode:'mock', pid:process.pid }),
    authorize: supplied => typeof supplied === 'string' && supplied.length === key.length && Buffer.byteLength(supplied) === key.length && timingSafeEqual(Buffer.from(supplied),Buffer.from(key)),
    stop,
  };
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  try {
    for (const id of selected) {
      if (stopping) break;
      const server = await startComponent(components[id],selected,controls);
      if (stopping) { await server.close(); break; }
      servers.push(server);
      console.log(`${id.padEnd(9)} ${components[id].origin+components[id].page}`);
    }
    if (!stopping) {
      await mkdir(join(root,'.dev-state'),{recursive:true});
      if (stopping) throw new Error('DEV startup interrupted.');
      await writeFile(state,JSON.stringify({key,pid:process.pid}),{mode:0o600}); published = true;
      if (stopping) { await unlink(state).catch(()=>{}); throw new Error('DEV startup interrupted.'); }
      console.log('\nDEV MOCK: no hardware, no installed services, no production data. Save source files to reload. Ctrl+C to stop.');
      if (!noBrowser && process.platform === 'win32') {
        const first = selected.length === 2 ? components[selected[1]] : components.hub;
        const child = spawn('explorer.exe',[first.origin+first.page],{stdio:'ignore',windowsHide:true});
        child.on('error',()=>console.log('Open the address above in your browser.')); child.unref();
      }
    }
  } catch (error) { console.error(error); process.exitCode=1; await stop(); }
}
