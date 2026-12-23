import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { presentationAssets } from '../shared/ui/vite-presentation.mjs';
import { sourcePresentationPlugins, usesServerRenderedPages } from '../scripts/dev/presentation.mts';

const html = '<html><head><!-- homehub-presentation --></head></html>';

test('Dreame bootstrap URLs bypass legacy immutable entries and match emitted content', () => {
  const plugin = presentationAssets({ versioned: true });
  const result = plugin.transformIndexHtml.handler(html);
  const emitted = new Map();
  plugin.generateBundle.handler.call({ emitFile: asset => emitted.set(asset.fileName, asset.source) });
  assert.equal(emitted.size, 2);
  let middleware;
  plugin.configureServer({
    middlewares: {
      use: fn => {
        middleware = fn;
      },
    },
  });
  for (const [name, content] of emitted) {
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 24);
    const url = `/${name}?v=${hash}`;
    assert.ok(result.includes(`"${url}"`));
    assert.ok(!result.includes(`"/${name}"`));
    assert.equal(content, readFileSync(new URL('../shared/ui/' + name.split('/').pop(), import.meta.url), 'utf8'));
    const headers = new Map();
    let response;
    middleware(
      { url },
      {
        setHeader: (key, value) => headers.set(key, value),
        end: body => {
          response = body;
        },
      },
      () => assert.fail('asset was not served'),
    );
    assert.equal(response, content);
    assert.equal(headers.get('Cache-Control'), 'no-store');
  }
  assert.match(result, /<link[^>]+>\s*<script[^>]+blocking="render"/);
  assert.match(presentationAssets().transformIndexHtml.handler(html), /src="\/assets\/presentation\.js"/);
});

test('presentation build rejects a missing or duplicated bootstrap marker', () => {
  const transform = presentationAssets().transformIndexHtml.handler;
  assert.throws(() => transform('<html><head></head></html>'), /exactly one/);
  assert.throws(() => transform(html.replace('</head>', '<!-- homehub-presentation --></head>')), /exactly one/);
  assert.match(transform(html), /presentation\.js/);
});

test('DEV uses the presentation transform only for marker-based source templates', () => {
  for (const name of ['index', 'manage']) {
    const source = readFileSync(new URL(`../hub/frontend/${name}.html`, import.meta.url), 'utf8');
    assert.equal(usesServerRenderedPages('hub'), true);
    assert.deepEqual(sourcePresentationPlugins('hub'), []);
    assert.doesNotMatch(source, /<!-- homehub-presentation -->/);
    assert.equal((source.match(/src="\/assets\/presentation\.js"/g) ?? []).length, 1);
    assert.equal((source.match(/href="\/assets\/presentation\.css"/g) ?? []).length, 1);
  }
  assert.equal(usesServerRenderedPages('camera'), true);
  assert.deepEqual(sourcePresentationPlugins('camera'), []);
  const shell = readFileSync(new URL('../apps/camera/web/shell.tsx', import.meta.url), 'utf8');
  assert.match(shell, /src=\{prefix \+ 'assets\/presentation\.js'\}\s+blocking="render"/);
  assert.match(shell, /href=\{prefix \+ 'assets\/presentation\.css'\}/);
  for (const [id, file] of Object.entries({
    aircare: 'apps/aircare/web/index.html',
    lighting: 'apps/lighting/web/index.html',
    switcher: 'apps/switcher/web/index.html',
    climate: 'apps/climate/frontend/index.html',
    dreame: 'apps/dreame/apps/web/index.html',
  })) {
    assert.equal(usesServerRenderedPages(id), false, id);
    const plugins = sourcePresentationPlugins(id);
    assert.equal(plugins.length, 1, id);
    const template = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    const transformed = plugins[0].transformIndexHtml.handler(template);
    assert.doesNotMatch(transformed, /<!-- homehub-presentation -->/);
    for (const [attribute, file] of [
      ['src', 'presentation.js'],
      ['href', 'presentation.css'],
    ]) {
      assert.equal(transformed.split(`${attribute}="./assets/${file}`).length - 1, 1, id);
    }
    assert.throws(() => plugins[0].transformIndexHtml.handler('<html/>'), /exactly one/);
    if (id === 'dreame') assert.match(transformed, /presentation\.js\?v=[a-f0-9]{24}/);
  }
});
