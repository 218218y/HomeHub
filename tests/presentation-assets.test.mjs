import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { presentationAssets } from '../shared/ui/vite-presentation.mts';
import { sourcePresentationPlugins, usesServerRenderedPages } from '../scripts/dev/presentation.mts';

const html = '<html><head><!-- homehub-presentation --></head></html>';

test('Dreame bootstrap URLs bypass legacy immutable entries and match emitted content', () => {
  const plugin = presentationAssets({ versioned: true });
  const result = plugin.transformIndexHtml.handler(html);
  const emitted = new Map();
  plugin.generateBundle.handler.call({ emitFile: asset => emitted.set(asset.fileName, asset.source) });
  assert.deepEqual(
    [...emitted.keys()].map(name => name.slice('assets/'.length)),
    ['presentation.css', 'presentation.js', 'heebo-hebrew.woff2', 'heebo-latin.woff2'],
  );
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
    // The page asks for the typeface early, under the plain name that the style sheet gives it.
    assert.equal(result.includes(`"${url}"`), !name.endsWith('.woff2'));
    assert.equal(result.includes(`<link rel="preload" href="/${name}" as="font"`), name.endsWith('.woff2'));
    assert.equal(result.includes(`"/${name}"`), name.endsWith('.woff2'));
    assert.deepEqual(content, readFileSync(new URL('../shared/ui/' + name.split('/').pop(), import.meta.url)));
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
    assert.deepEqual(response, content);
    assert.equal(headers.get('Content-Type') === 'font/woff2', name.endsWith('.woff2'));
    assert.equal(headers.get('Cache-Control'), name.endsWith('.woff2') ? 'max-age=604800' : 'no-store');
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

test('one palette names the colours of every application, and every used name is defined', () => {
  const read = file =>
    readFileSync(new URL('../' + file, import.meta.url), 'utf8')
      .replaceAll('\r\n', '\n')
      .replace(/\/\*[\s\S]*?\*\//g, '');
  const palette = 'page surface raised edge text muted accent accent-soft warn'.split(' ').map(name => '--' + name);
  const blocks = [...read('shared/ui/presentation.css').matchAll(/^(html[^{]*?) \{\n([^}]*)\}/gm)]
    .map(([, selector, body]) => ({ selector, names: [...body.matchAll(/(--[\w-]+):/g)].map(match => match[1]) }))
    .filter(({ names }) => names.includes('--page'));
  // The sizes stand beside the palette and are the same for every application.
  const sizes = [...read('shared/ui/presentation.css').matchAll(/(--(?:font|(?:text|weight|radius)-[\w-]+)):/g)].map(
    ([, name]) => name,
  );
  // The shared default and five applications of their own, light and dark.
  assert.equal(blocks.length, 12);
  for (const { selector, names } of blocks) assert.deepEqual(names, palette, selector);
  assert.equal(blocks.filter(({ selector }) => selector.includes('[data-theme="dark"]')).length, 6);

  const shared = [
    'react/app-header.css',
    'react/home-shortcuts.css',
    'react/view-only-note.css',
    'floating-notice.css',
    'react/weekday-picker.css',
  ];
  const widget = shared.map(name => 'shared/ui/' + name);
  const applications = {
    hub: [
      'shared/ui/base.css',
      'shared/ui/camera-archive.css',
      'hub/frontend/style.css',
      'hub/frontend/manage.css',
      widget[1],
    ],
    camera: ['shared/ui/base.css', 'shared/ui/camera-archive.css', 'apps/camera/public/style.css'],
    lighting: [...widget, 'shared/ui/react/device-screens.css', 'apps/lighting/web/app.css'],
    switcher: [...widget, 'shared/ui/react/device-screens.css', 'apps/switcher/web/style.css'],
    aircare: [...widget, 'shared/ui/react/device-screens.css', 'apps/aircare/web/style.css'],
    climate: [...widget, 'apps/climate/frontend/style.css'],
    dreame: [...widget.slice(1), 'apps/dreame/apps/web/src/styles.css'],
  };
  for (const [id, files] of Object.entries(applications)) {
    const css = files.map(read).join('\n');
    const common = read('shared/ui/presentation.css');
    const defined = new Set([...(common + css).matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]));
    for (const [, name] of (common + css).matchAll(/@property (--[\w-]+)/g)) defined.add(name);
    // A few sizes come from the script that measures them.
    const scripts = {
      camera: ['apps/camera/public/camera-layout.js'],
      aircare: ['apps/aircare/web/controls.tsx', 'apps/aircare/web/Air.tsx'],
    };
    for (const script of scripts[id] ?? [])
      for (const [, name] of read(script).matchAll(/'(--[\w-]+)'/g)) defined.add(name);
    const missing = [...css.matchAll(/var\((--[\w-]+)\s*\)/g)]
      .map(match => match[1])
      .filter(name => !defined.has(name));
    assert.deepEqual([...new Set(missing)], [], id + ' uses a colour or size that nothing defines');
    for (const [, body] of css.matchAll(/(?:^|\})\s*(?::root|html)[^{}]*\{([^}]*)\}/g))
      for (const name of [...palette, ...sizes])
        assert.ok(!new RegExp(name + '\\s*:').test(body), `${id} defines ${name} beside the shared palette`);
  }
});

test('every page has the one typeface, from files beside its style sheet', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const faces = css => css.match(/@font-face \{[^}]*\}/g);
  const shared = faces(read('shared/ui/presentation.css'));
  assert.deepEqual(
    shared.map(face => /url\('([^']+)'\)/.exec(face)[1]),
    ['./heebo-hebrew.woff2', './heebo-latin.woff2'],
  );
  assert.deepEqual(faces(read('cloud-web/site.css')), shared);
  // Every page asks for both files before it can paint; the marker-based pages receive this from the build.
  for (const [file, folder] of [
    ['hub/frontend/index.html', '/assets/'],
    ['hub/frontend/manage.html', '/assets/'],
    ['cloud-web/index.html', '/'],
    ['platform/gateway-page.mts', '/assets/'],
  ])
    for (const name of ['heebo-hebrew.woff2', 'heebo-latin.woff2'])
      assert.ok(read(file).includes(`<link rel="preload" href="${folder}${name}" as="font"`), file);
  const pages = [
    'shared/ui/base.css',
    'hub/frontend/style.css',
    'hub/frontend/manage.css',
    'cloud-web/site.css',
    'shared/ui/react/device-screens.css',
    'shared/ui/camera-archive.css',
    'apps/camera/public/style.css',
    'apps/lighting/web/app.css',
    'apps/switcher/web/style.css',
    'apps/aircare/web/style.css',
    'apps/climate/frontend/style.css',
    'apps/dreame/apps/web/src/styles.css',
  ];
  for (const file of pages) {
    const css = read(file).replace(/@font-face \{[^}]*\}/g, '');
    assert.doesNotMatch(css, /(?<![\w-])font(?:-family)?:[^;]*(?:Segoe|Arial|Heebo|system-ui|(?<!-)sans-serif)/, file);
  }
});

test('Text, weight and corners take their size from the shared scale', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // cloud-web is a separate site, which does not load the shared style sheet.
  const files = [
    ...[
      'base',
      'floating-notice',
      'react/app-header',
      'react/device-screens',
      'react/home-shortcuts',
      'react/view-only-note',
    ].map(name => `shared/ui/${name}.css`),
    'hub/frontend/style.css',
    'hub/frontend/manage.css',
    'apps/camera/public/style.css',
    'apps/lighting/web/app.css',
    'apps/switcher/web/style.css',
    'apps/aircare/web/style.css',
    'apps/climate/frontend/style.css',
    'apps/dreame/apps/web/src/styles.css',
  ];
  const pixels = (number, unit) => Number(number) * (unit === 'rem' ? 16 : 1);
  const own = [];
  for (const file of files) {
    const css = read(file).replace(/@font-face\s*\{[^}]*\}/g, '');
    for (const [text, name, value] of css.matchAll(
      /(?<![\w-])(font-size|font-weight|font|border(?:-[a-z]+)*-radius)\s*:\s*([^;}]+)/g,
    )) {
      // Fluid sizes are chosen for the width of their container.
      const fixed = value.replace(/clamp\([^)]*\)/g, '').replace(/\/\s*[\d.]+(?:px|rem)/, '');
      const sizes = [...fixed.matchAll(/(?<![\w.-])(\d*\.?\d+)(px|rem)\b/g)].map(([, n, unit]) => pixels(n, unit));
      const allowed = name.endsWith('radius')
        ? sizes.length === 0 || new Set(sizes).size > 1 // Corners that differ from each other belong to a drawing.
        : sizes.every(size => size >= 28) && !/(?<![\w.-])[5-9]\d\d(?![\w.])/.test(fixed);
      if (!allowed) own.push(file + ': ' + text.trim());
    }
  }
  assert.deepEqual(own, [], 'use --text-*, --weight-* or --radius-* from shared/ui/presentation.css');
});

test('Every class that a style sheet names is used by a page', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(file => file && existsSync(join(root, file)) && !/(?:^|\/)tests?\//.test(file));
  const read = pattern =>
    files.filter(file => pattern.test(file)).map(file => [file, readFileSync(join(root, file), 'utf8')]);
  const words = new Set(
    read(/\.(?:[cm]?[jt]sx?|html|py|rs)$/).flatMap(([, source]) => source.match(/[A-Za-z][\w-]*/g) ?? []),
  );
  // These names are put together at run time, from the kind of the thing that they show.
  const built = /^(?:app-\w+|\w+-(?:scene|body)|day-(?:rail|tick)-\w+|lucide)$/;
  const unused = read(/\.css$/).flatMap(([file, css]) => {
    const selectors = css.replace(/\/\*[^]*?\*\//g, '').replace(/\{[^{}]*\}/g, '{}');
    return [...new Set([...selectors.matchAll(/\.([A-Za-z][\w-]*)/g)].map(([, name]) => name))]
      .filter(name => !words.has(name) && !built.test(name))
      .map(name => file + ': .' + name);
  });
  assert.deepEqual(unused, []);
});

test('No style sheet holds a picture of its own: the site of the gateway refuses it', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const sheets = execFileSync('git', ['ls-files', '-z', '*.css'], { cwd: root, encoding: 'utf8' }).split('\0');
  const own = sheets.filter(
    file => file && existsSync(join(root, file)) && /url\(\s*["']?data:/.test(readFileSync(join(root, file), 'utf8')),
  );
  assert.deepEqual(own, []);
});
