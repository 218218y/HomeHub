import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { cameraCatalog } from '../camera-catalog.mjs';
import { catalogShell } from '../catalog-html.mjs';

const id = name => createHash('sha256').update(name).digest('hex').slice(0, 24);

test('partial and restarted catalogs retain names and layout identities without retaining credentials or routing authority', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-camera-catalog-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const directory = pathToFileURL(folder + sep);
  const identity = 'device-' + id('group');
  const identities = new Map([['native-only', identity]]);
  const features = new Map([['native-only', { direct: true, group: 'ephemeral-group' }]]);
  const streams = { 'engine-only': { producers: [{ url: 'rtsp://internal-secret' }] } };
  const first = cameraCatalog(directory, id);
  const fresh = await first.update({ streams, identities, features });
  assert.equal(fresh.cameras.get(id('native-only')).features.direct, true);
  const disk = await readFile(new URL('camera-catalog-cache.json', directory), 'utf8');
  assert.doesNotMatch(disk, /internal-secret|ephemeral-group/);

  const restarted = cameraCatalog(directory, id);
  const cached = await restarted.cached();
  assert.deepEqual(cached.cameras.get(id('native-only')).membership, ['xiaomi']);
  assert.equal(cached.cameras.get(id('native-only')).features, undefined);
  const html = catalogShell(
    '<section id="camera-grid"></section>',
    cached,
    new Map([[identity, { alias: '"><img src="/secret">', room: 'A & B' }]]),
  );
  assert.match(html, /data-cached-catalog=.*&lt;img/);
  assert.doesNotMatch(html, /<img|internal-secret|ephemeral-group|features|producers/);
  const scoped = catalogShell('<section id="camera-grid"></section>', cached, new Map(), identity);
  assert.match(scoped, /native-only/);
  assert.doesNotMatch(scoped, /engine-only/);
  assert.equal(
    catalogShell('<section id="camera-grid"></section>', cached, new Map(), 'device-' + id('absent')),
    '<section id="camera-grid"></section>',
  );
  const stale = await restarted.update({ streams: null, identities: null });
  assert.deepEqual(stale.sources, { go2rtc: 'stale', xiaomi: 'stale' });
  assert.equal(stale.cameras.size, 2);
  assert.equal(stale.cameras.get(id('native-only')).layoutId, identity);
  assert.equal(stale.cameras.get(id('native-only')).features, undefined);
  assert.equal(stale.cameras.get(id('engine-only')).stream, null);
  assert.notEqual(stale.revision, fresh.revision);

  const duplicate = await restarted.update({
    streams,
    identities: new Map([...identities, ['duplicate', identity]]),
    features,
  });
  assert.equal(duplicate.cameras.get(id('native-only')).layoutId, identity);
  assert.equal(duplicate.cameras.get(id('duplicate')).layoutId, id('duplicate'));

  const empty = await restarted.update({ streams: {}, identities: new Map(), features: new Map() });
  assert.deepEqual(empty.sources, { go2rtc: 'empty', xiaomi: 'empty' });
  assert.equal(empty.cameras.size, 0);
});

test('invalid cached native identities never become camera layout identities', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-camera-catalog-invalid-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const directory = pathToFileURL(folder + sep);
  const identity = 'device-' + id('lens');
  const row = { name: 'first', identity, layoutId: identity };
  for (const native of [
    [{ ...row, identity: [identity] }],
    [row, { ...row, name: 'second' }],
    [row, { ...row, layoutId: id('second') }],
  ]) {
    await writeFile(
      new URL('camera-catalog-cache.json', directory),
      JSON.stringify({ engine: [{ name: 'engine' }], native }),
    );
    const catalog = await cameraCatalog(directory, id).cached();
    assert.equal(catalog.sources.xiaomi, 'unavailable');
    assert.deepEqual([...catalog.cameras.keys()], [id('engine')]);
  }
});

test('invalid cached engine names cannot be reported as a complete stale source', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'homehub-camera-catalog-duplicate-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const directory = pathToFileURL(folder + sep);
  await writeFile(
    new URL('camera-catalog-cache.json', directory),
    JSON.stringify({ engine: [{ name: 'engine' }, { name: 'engine' }], native: [] }),
  );
  const catalog = await cameraCatalog(directory, id).cached();
  assert.equal(catalog.sources.go2rtc, 'unavailable');
  assert.equal(catalog.sources.xiaomi, 'stale');
  assert.equal(catalog.cameras.size, 0);
});
