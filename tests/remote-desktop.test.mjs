import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { connectionFile, connectionLink, createRemoteDesktop, deviceKind, openConnection } from '../platform/remote-desktop.mjs';

const agents = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36',
  android: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile Safari/537.36',
  other: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
};
const cloudOrigin = 'https://home.example.test';
const computer = 'home-remote.example.test';

test('Each device gets what its Remote Desktop application opens', () => {
  for (const [kind, userAgent] of Object.entries(agents)) assert.equal(deviceKind({ userAgent }), kind);
  assert.equal(deviceKind({ userAgent: agents.windows, userAgentData: { platform: 'Android' } }), 'android');
  assert.throws(() => connectionLink(computer, 'android'), /connection file/);
  const link = connectionLink(computer, 'other');
  assert.equal(connectionLink(computer, 'windows'), 'homehub-remote-desktop:connect');
  assert.equal(link, 'rdp://full%20address=s%3Ahome-remote.example.test%3A3389');
  assert.equal(decodeURIComponent(link), 'rdp://full address=s:home-remote.example.test:3389');
  for (const device of ['windows', 'other'])
    assert.ok(URL.canParse(connectionLink(computer, device)), device);
  const file = connectionFile(computer);
  assert.match(file, /^full address:s:home-remote\.example\.test:3389\r\n/);
  assert.match(file, /\r\nauthentication level:i:2\r\nenablecredsspsupport:i:1\r\n/);
  assert.doesNotMatch(file, /username|password/i);
  // A name must not be able to add a setting, another application or another address.
  for (const name of ['', 'a b', 'a\r\nusername:s:x', 'a#Intent;package=x', 'a:3390', 'a/b', '-a', 'a.', null, {}]) {
    assert.throws(() => connectionLink(name, 'android'));
    assert.throws(() => connectionFile(name));
  }
});

test(
  'The installed Windows link always opens the home computer and ignores what is written in it',
  { skip: process.platform !== 'win32' },
  async () => {
    const script = `$ErrorActionPreference = 'Stop'
      . $env:HOMEHUB_COMMON_SCRIPT
      $parent = 'HKCU:\\Software\\HomeHub-Test-' + [guid]::NewGuid().ToString('N')
      try {
        $key = "$parent\\link"
        # An update registers it again, also for another computer.
        RegisterHomeHubRemoteDesktop $key 'old.example.test'
        RegisterHomeHubRemoteDesktop $key '${computer}'
        $refused = @(foreach ($name in '', 'a b', 'a" /shadow:1 "', '-a', "a\`n", '%1') {
          try { RegisterHomeHubRemoteDesktop $key $name } catch { 'refused' }
        }).Count
        $item = Get-Item -LiteralPath $key
        @{
          scheme = Split-Path -Leaf $RemoteDesktopLink
          name = $item.GetValue('')
          protocol = $item.GetValue('URL Protocol')
          command = (Get-Item -LiteralPath "$key\\shell\\open\\command").GetValue('')
          system = Join-Path $env:SystemRoot 'System32'
          refused = $refused
        } | ConvertTo-Json -Compress
      } finally { if (Test-Path -LiteralPath $parent) { Remove-Item -LiteralPath $parent -Recurse -Force } }`;
    const common = fileURLToPath(new URL('../scripts/Common.ps1', import.meta.url));
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, HOMEHUB_COMMON_SCRIPT: common }, windowsHide: true, timeout: 60000 },
    );
    const { system, ...link } = JSON.parse(stdout);
    assert.deepEqual(link, {
      scheme: new URL(connectionLink(computer, 'windows')).protocol.slice(0, -1),
      name: 'URL:HomeHub remote desktop',
      protocol: '',
      command: `"${system}\\mstsc.exe" /v:${computer}:3389`,
      refused: 6,
    });
  },
);

function openPage({ device = 'windows', name = computer, framed = false } = {}) {
  const element = hidden => ({
    hidden,
    textContent: '',
    listeners: {},
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    },
  });
  const nodes = {
    '#remote-desktop': element(true),
    '#remote-desktop-help': element(true),
    '#remote-desktop-text': element(false),
    '#remote-desktop-file': element(false),
  };
  const sent = [],
    downloads = [];
  const window = {
    ...element(false),
    navigator: { userAgent: agents[device] },
    location: { href: 'https://' + computer + ':38739/' },
  };
  window.parent = framed ? { postMessage: (...message) => sent.push(message) } : window;
  const document = {
    querySelector: id => nodes[id],
    createElement: () => ({
      click() {
        downloads.push(this.download);
      },
    }),
  };
  const remote = createRemoteDesktop({ window, document, computer: name, cloudOrigin });
  return {
    remote,
    window,
    sent,
    downloads,
    button: nodes['#remote-desktop'],
    help: nodes['#remote-desktop-help'],
    text: nodes['#remote-desktop-text'],
    file: nodes['#remote-desktop-file'],
  };
}

test('The button appears only for an allowed account, on a page that names the home computer', () => {
  const page = openPage();
  assert.equal(page.button.hidden, true);
  page.remote.allow(true);
  assert.equal(page.button.hidden, false);
  page.button.listeners.click();
  assert.equal(page.help.hidden, false);
  page.remote.allow(false);
  assert.deepEqual([page.button.hidden, page.help.hidden], [true, true], 'signing out removes both');
  for (const name of [null, '', 'evil.example/x']) {
    const unnamed = openPage({ name });
    unnamed.remote.allow(true);
    assert.equal(unnamed.button.hidden, true);
  }
});

test('A click opens the application or downloads the Android connection file, and delegates when framed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const device of ['windows', 'android', 'other']) {
    const direct = openPage({ device });
    direct.remote.allow(true);
    direct.button.listeners.click();
    if (device === 'android') {
      assert.deepEqual(direct.downloads, ['HomeHub.rdp']);
      assert.equal(direct.window.location.href, 'https://' + computer + ':38739/');
    } else assert.equal(direct.window.location.href, connectionLink(computer, device));
    const framed = openPage({ device, framed: true });
    framed.remote.allow(true);
    const before = framed.window.location.href;
    framed.button.listeners.click();
    assert.equal(framed.window.location.href, before);
    assert.deepEqual(framed.sent, [[{ type: 'homehub:remote-desktop', version: 1 }, cloudOrigin]]);
    // The file remains for a computer without HomeHub, and for the application on a phone.
    for (const page of [direct, framed]) {
      const before = page.downloads.length;
      page.file.listeners.click();
      assert.deepEqual(page.downloads, Array(before + 1).fill('HomeHub.rdp'));
    }
  }
  const phone = openPage({ device: 'android' });
  phone.remote.allow(true);
  phone.button.listeners.click();
  assert.ok(phone.text.textContent.includes(computer), 'the address can be typed by hand');
  let file;
  t.mock.method(URL, 'createObjectURL', blob => {
    file = blob;
    return 'blob:connection';
  });
  const downloads = [];
  const document = { createElement: () => ({ click() { downloads.push([this.href, this.download]); } }) };
  const window = { location: { href: '' } };
  openConnection(window, document, computer, 'android');
  assert.deepEqual(downloads, [['blob:connection', 'HomeHub.rdp']]);
  assert.equal(window.location.href, '');
  assert.equal(await file.text(), connectionFile(computer));
});
