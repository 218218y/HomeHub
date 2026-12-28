import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionFile, connectionLink, createRemoteDesktop, deviceKind } from '../platform/remote-desktop.mjs';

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
  assert.equal(
    connectionLink(computer, 'android'),
    'intent://full%20address=s%3Ahome-remote.example.test%3A3389#Intent;scheme=rdp;package=com.microsoft.rdc.androidx;end',
  );
  const link = connectionLink(computer, 'other');
  assert.equal(link, 'rdp://full%20address=s%3Ahome-remote.example.test%3A3389');
  assert.equal(decodeURIComponent(link), 'rdp://full address=s:home-remote.example.test:3389');
  for (const device of ['android', 'other']) assert.ok(URL.canParse(connectionLink(computer, device)), device);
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

function openPage({ device = 'windows', scope = 'tailnet', framed = false, cloud = cloudOrigin } = {}) {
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
    location: { hostname: computer, href: 'https://' + computer + ':38739/' },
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
  const remote = createRemoteDesktop({ window, document, scope, cloudOrigin: cloud });
  const tell = (name, { origin = cloudOrigin, source = window.parent, version = 1 } = {}) =>
    window.listeners.message({ origin, source, data: { type: 'homehub:home-computer', version, name } });
  return {
    remote,
    window,
    sent,
    downloads,
    tell,
    button: nodes['#remote-desktop'],
    help: nodes['#remote-desktop-help'],
    text: nodes['#remote-desktop-text'],
    file: nodes['#remote-desktop-file'],
  };
}

test('The button appears only for an allowed account that knows the home computer', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const direct = openPage();
  assert.equal(direct.button.hidden, true);
  direct.remote.allow(true);
  assert.equal(direct.button.hidden, false);
  direct.button.listeners.click();
  assert.equal(direct.help.hidden, false);
  direct.remote.allow(false);
  assert.deepEqual([direct.button.hidden, direct.help.hidden], [true, true], 'signing out removes both');
  // The gateway of another computer, opened without the site, does not know which one is the home computer.
  const own = openPage({ scope: 'this-pc' });
  own.remote.allow(true);
  assert.equal(own.button.hidden, true);
  const framed = openPage({ scope: 'this-pc', framed: true });
  framed.remote.allow(true);
  for (const [name, message] of [
    [computer, { origin: 'https://evil.example' }],
    [computer, { source: {} }],
    [computer, { version: 2 }],
    ['evil.example/x', {}],
  ]) {
    framed.tell(name, message);
    assert.equal(framed.button.hidden, true);
  }
  framed.tell(computer);
  assert.equal(framed.button.hidden, false);
});

test('A click opens the connection by itself, or asks the site when the page is inside it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const windows = openPage({ framed: true });
  windows.remote.allow(true);
  windows.tell(computer);
  windows.button.listeners.click();
  assert.deepEqual([windows.downloads, windows.sent], [['HomeHub.rdp'], []]);
  assert.equal(windows.file.hidden, true);
  const phone = openPage({ device: 'android' });
  phone.remote.allow(true);
  phone.button.listeners.click();
  assert.equal(phone.window.location.href, connectionLink(computer, 'android'));
  assert.ok(phone.text.textContent.includes(computer), 'the address can be typed by hand');
  assert.deepEqual([phone.file.hidden, phone.downloads], [false, []]);
  phone.file.listeners.click();
  assert.deepEqual(phone.downloads, ['HomeHub.rdp']);
  const tablet = openPage({ device: 'android', framed: true });
  tablet.remote.allow(true);
  tablet.tell(computer);
  const before = tablet.window.location.href;
  tablet.button.listeners.click();
  assert.equal(tablet.window.location.href, before);
  assert.deepEqual(tablet.sent, [[{ type: 'homehub:remote-desktop', version: 1 }, cloudOrigin]]);
});
