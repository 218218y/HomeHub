// Run after npm dependencies are restored, with all DEV ports free.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { normalizePath } from 'vite';
import { components, root } from './config.mjs';
import { startComponent } from './server.mjs';
const selected=Object.keys(components);
const expected={hub:'/home-client.tsx',camera:'/assets/cameras.js',aircare:'/main.tsx',lighting:'/main.tsx',switcher:'/main.tsx',climate:'/main.tsx',dreame:'/src/main.tsx'};
async function assertPresentation(c, html) {
  assert.doesNotMatch(html, /<!-- homehub-presentation -->/);
  for (const [attribute, name, mime, accept] of [
    ['src', 'presentation.js', /javascript/, '*/*'], ['href', 'presentation.css', /css/, 'text/css,*/*;q=0.1'],
  ]) {
    const urls = [...html.matchAll(new RegExp(`${attribute}="([^" ]*/${name.replace('.', '\\.')}(?:\\?[^" ]*)?)"`, 'g'))];
    assert.equal(urls.length, 1, `${c.id}: exactly one ${name}`);
    const asset = await fetch(new URL(urls[0][1], c.origin), { headers: { Accept: accept } });
    assert.equal(asset.status, 200, `${c.id}: ${name}`);
    assert.match(asset.headers.get('content-type'), mime);
    assert.ok((await asset.text()).length > 0);
  }
}

test('All real source pages and entry modules are served by Vite', {timeout:180000}, async t=>{
  for(const id of selected) {
    await t.test(id, async()=>{
      const c=components[id]; const server=await startComponent(c,selected);
      try {
        const page=await fetch(c.origin+c.page);
        assert.equal(page.status,200); const html=await page.text();
        assert.ok(html.includes('DEV MOCK ·')); assert.match(page.headers.get('content-security-policy'), /script-src 'self' 'nonce-/); assert.ok(html.includes(expected[id]),html.slice(0,500));
        await assertPresentation(c, html);
        const module=await fetch(c.origin+expected[id]); assert.equal(module.status,200); assert.match(module.headers.get('content-type'),/javascript/);
        const hmr=await fetch(c.origin+'/@vite/client'); assert.equal(hmr.status,200);
        const foreign=await fetch(c.origin+'/health',{headers:{Origin:'https://foreign.invalid'}}); assert.equal(foreign.status,403);
        if(id==='hub') {
          const gitConfig = join(root, '.git/config');
          // A linked checkout has a .git pointer file instead of a directory.
          const gitMetadata = existsSync(gitConfig) ? gitConfig : join(root, '.git');
          const unavailable = await fetch(c.origin + '/@fs/' + normalizePath(gitMetadata));
          assert.equal(unavailable.status, 403);
          const sameSite = await fetch(c.origin + '/health', { headers: { 'Sec-Fetch-Site': 'same-site' } });
          assert.equal(sameSite.status, 403);
          const bridge = await fetch(c.origin + '/camera-browser-state');
          assert.ok(bridge.headers.get('content-security-policy').includes('frame-ancestors ' + components.camera.origin));
          assert.ok((await bridge.text()).includes('/assets/camera-browser-state.js'));
          const manage=await fetch(c.origin+'/manage/'); assert.equal(manage.status,200); const manageHtml=await manage.text(); assert.match(manageHtml,/\/manage-client\.tsx/); await assertPresentation(c, manageHtml);
          const link=await fetch(c.origin+'/apps/aircare',{redirect:'manual'}); assert.equal(link.headers.get('location'),components.aircare.origin+'/');
        }
        if(id==='camera') {
          const recordings=await fetch(c.origin+'/cameras/recordings/'); assert.equal(recordings.status,200); const recordingsHtml=await recordings.text(); assert.match(recordingsHtml,/review-camera/); await assertPresentation(c, recordingsHtml);
          const live = await module.text();
          assert.match(live, /refreshCatalog/);
          assert.match(live, /import \{ mountLivePlayback \} from '\.\/camera-shell\.js'/);
          assert.match(recordingsHtml, /src="\/assets\/recordings\.js"/);
          const controller = await fetch(c.origin + '/assets/archive-controller.js');
          assert.equal(controller.status, 200);
          assert.match(await controller.text(), /from '\.\/camera-shell\.js'/);
          const shell = await fetch(c.origin + '/assets/camera-shell.js');
          assert.equal(shell.status, 200);
          assert.match(shell.headers.get('content-type'), /javascript/);
          const entry = await shell.text();
          assert.match(entry, /mountArchiveTimeline/);
          assert.match(entry, /mountLivePlayback/);
        }
        if(id==='aircare') {
          const data=await fetch(c.origin+'/api/devices').then(r=>r.json());
          const update=await fetch(c.origin+`/api/devices/${data.devices[0].id}/command`,{method:'POST',headers:{Origin:c.origin,'Content-Type':'application/json'},body:JSON.stringify({field:'favoriteLevel',value:7})});
          assert.equal(update.status,200);
          assert.equal((await fetch(c.origin+'/api/devices').then(r=>r.json())).devices[0].values.favoriteLevel,7);
        }
      } finally { await server.close(); }
    });
  }
});
