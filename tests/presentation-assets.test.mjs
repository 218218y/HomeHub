import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { presentationAssets } from '../shared/ui/vite-presentation.mjs';

const html = '<html><head><!-- homehub-presentation --></head></html>';

test('Dreame bootstrap URLs bypass legacy immutable entries and match emitted content', () => {
  const plugin = presentationAssets({ versioned: true });
  const result = plugin.transformIndexHtml.handler(html);
  const emitted = new Map();
  plugin.generateBundle.handler.call({ emitFile: asset => emitted.set(asset.fileName, asset.source) });
  assert.equal(emitted.size, 2);
  let middleware;
  plugin.configureServer({ middlewares: { use: fn => { middleware = fn; } } });
  for (const [name, content] of emitted) {
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 24);
    const url = `/${name}?v=${hash}`;
    assert.ok(result.includes(`"${url}"`));
    assert.ok(!result.includes(`"/${name}"`));
    assert.equal(content, readFileSync(new URL('../shared/ui/' + name.split('/').pop(), import.meta.url), 'utf8'));
    const headers = new Map();
    let response;
    middleware({ url }, { setHeader: (key, value) => headers.set(key, value), end: body => { response = body; } }, () => assert.fail('asset was not served'));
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
