import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The part of the product that a file belongs to. */
function part(path) {
  const [top, name] = path.split('/');
  return ['apps', 'shared'].includes(top) ? `${top}/${name}` : top;
}

/**
 * Which files of one part may load which files of another. An application knows only what is shared;
 * it reaches the Platform and other applications through their addresses. See docs/architecture.md.
 */
const allowed = [
  [/^apps\/camera\/[^/]+\.mts$/, /^shared\/node\//],
  [/^apps\/[^/]+\//, /^shared\/ui\//],
  // The home page shows cameras with the browser code of the camera application itself.
  [/^hub\/(?:frontend\/|camera-inventory\.js$)/, /^apps\/camera\/(?:public|web)\//],
  [/^hub\/frontend\//, /^(?:config\/apps\.json$|shared\/(?:ui|contracts)\/)/],
  [/^hub\/[^/]+\.mts$/, /^(?:shared\/(?:node|contracts)\/|platform\/(?:rpc|upstream-websocket)\.mts$)/],
  [/^hub\/build\.mts$/, /^scripts\/render-web\.mts$/],
  [/^platform\//, /^shared\/(?:node|contracts)\//],
  [/^cloud-web\/remote-desktop\.d\.ts$/, /^platform\/remote-desktop\.mjs$/],
];
const permitted = (from, to) => part(from) === part(to) || allowed.some(([a, b]) => a.test(from) && b.test(to));

const importPattern = /(?:\bfrom\s+|\bimport\s+|\bimport\()['"](\.[^'"]+)['"]/g;

async function edges() {
  const listed = execFileSync('git', ['-C', root, 'ls-files', '-z', 'apps', 'cloud-web', 'hub', 'platform', 'shared'], {
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  const files = listed
    .split('\0')
    .filter(path => /\.(?:mts|mjs|ts|tsx|js)$/.test(path))
    .filter(path => !/\/(?:tests|contract-tests|research)\/|\.test\./.test(path));
  const found = [];
  for (const from of files) {
    const text = await fs.readFile(join(root, from), 'utf8');
    for (const [, target] of text.matchAll(importPattern))
      found.push([from, posix.normalize(posix.join(posix.dirname(from), target))]);
  }
  return found;
}

test('every part of the product loads only the parts that it may know', async () => {
  const found = await edges();
  assert.ok(found.length > 1000, 'the imports were read');
  const crossing = found.filter(([from, to]) => !permitted(from, to)).map(([from, to]) => `${from} loads ${to}`);
  assert.deepEqual(crossing, []);
  // A permission that nobody uses any more would hide the next crossing.
  for (const [from, to] of allowed)
    assert.ok(
      found.some(([a, b]) => part(a) !== part(b) && from.test(a) && to.test(b)),
      `${from} -> ${to} is not needed`,
    );
});

test('a crossing between applications, or into the Platform, is refused', () => {
  for (const [from, to] of [
    ['apps/lighting/web/app.tsx', 'apps/switcher/web/icons.tsx'],
    ['apps/camera/server.mts', 'platform/rpc.mts'],
    ['apps/climate/frontend/App.tsx', 'hub/frontend/manage.tsx'],
    ['hub/server.mts', 'platform/supervisor.mts'],
    ['hub/server.mts', 'apps/camera/server.mts'],
    ['hub/frontend/manage.tsx', 'platform/rpc.mts'],
    ['shared/ui/react/Icon.tsx', 'apps/camera/web/theme.tsx'],
    ['shared/node/atomic-json.mts', 'platform/paths.mts'],
    ['platform/supervisor.mts', 'hub/server.mts'],
    ['cloud-web/connection-paths.js', 'platform/gateway.mts'],
  ])
    assert.equal(permitted(from, to), false, `${from} -> ${to}`);
});
