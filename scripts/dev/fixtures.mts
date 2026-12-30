// Deliberately in-memory demo data. No imports from hardware, storage or production services.
import { randomUUID } from 'node:crypto';
import { components } from './config.mts';
import type { DreameShortcutSnapshot } from '../../hub/frontend/dreame-shortcut-contract.mts';
import type { Unchecked } from '../unchecked.mts';
import {
  dreameIdentity,
  dreameShortcutActions,
  readDreameIntent,
} from '../../hub/frontend/dreame-shortcut-contract.mts';
/** What a browser sent. The demo stores it as it is, like the simple editors it stands for. */
type Body = Record<string, Unchecked>;
type Reply = { status: number; body: unknown };
type Item = { id: string; [field: string]: Unchecked };
type AirDevice = ReturnType<typeof fixtureAir>;
type Slot = { id: string; enabled: boolean; [field: string]: unknown };
export type CameraFixture = { id: string; name: string; alias: string; room: string; layoutId: string };

const now = () => Math.floor(Date.now() / 1000);
const verified = () => ({ state: 'verified', code: 'verified', retryable: false });
const success = () => ({ status: 'verified', result: 'verified', outcome: verified() });
const missing = (): Reply => ({ status: 404, body: { detail: 'devUnsupported' } });
const reply = (body: unknown, status = 200): Reply => ({ status, body });
const identifier = () => randomUUID().replaceAll('-', '');
const fixtureAir = (id: string, name: string, room: string, pm25: number) => ({
  id,
  name,
  room,
  model: 'zhimi.airp.mb5',
  ip: '192.0.2.20',
  availability: 'online',
  checkedAt: now(),
  values: {
    power: true,
    mode: 0,
    pm25,
    temperature: 24,
    humidity: 48,
    filterRemaining: 78,
    filterDays: 110,
    favoriteLevel: 4,
    sound: true,
    childLock: false,
    brightness: 2,
  } as Record<string, boolean | number>,
  controls: ['power', 'mode', 'favoriteLevel', 'sound', 'childLock', 'brightness'],
});
const lamp = {
  main_power: true,
  main_brightness: 72,
  main_kelvin: 3500,
  main_night: false,
  ambient_power: true,
  ambient_brightness: 42,
  ambient_kelvin: 3000,
  ambient_rgb: 0xffae63,
  ambient_hue: 35,
  ambient_saturation: 60,
  ambient_mode: 2,
};
const switchDevice: Item = {
  id: '000000000000000000000001',
  name: 'Switcher Demo',
  alias: 'מתג לדוגמה',
  room: 'סלון',
  model: 'Switcher',
  favorite: true,
  online: true,
  busy: false,
  auth_required: false,
  state: 'off',
  watts: 0,
  remaining: null,
  reading_age: 0,
  source: 'demo',
  tcp: true,
  power: true,
  timer: true,
  schedules: true,
  auto_shutdown: true,
  auto_seconds: 3600,
  schedule_summary: { active: 0, stale: false, next: null },
};
const climateDevice: Item = {
  id: 'demo-climate',
  name: 'מזגן לדוגמה',
  area: 'סלון',
  favorite: true,
  online: true,
  ip: '192.0.2.30',
  version: 1,
  firmware: 'demo',
  last_seen: now(),
  capabilities: ['power', 'mode', 'temperature', 'fan', 'vertical', 'horizontal', 'sleep', 'display', 'energy'],
  state: {
    power: 1,
    mode: 1,
    temperature: 24,
    room: 26,
    fan: 2,
    vertical: 0,
    horizontal: 0,
    sleep: 0,
    display: 1,
    energy: 0,
  },
  auto_off: 0,
  off_at: null,
  timer_failed: false,
};
const phaseAfter = { start: 'cleaning', pause: 'paused', resume: 'cleaning', dock: 'docked', stop: 'idle' } as const;
export const dreameShortcutFixtureId = '00000000-0000-4000-8000-000000000001';
const ruleDefaults = {
  kind: 'weekly',
  time: '08:00',
  end: null,
  at: null,
  days: [0, 1, 2, 3, 4],
  enabled: true,
  paused_until: null,
  next: null,
  skipping: false,
};
function collection(items: Item[], path: string[], method: string, body: Body, defaults: Body = {}) {
  const id = path[1];
  const index = items.findIndex(item => item.id === id);
  const found = items[index];
  if (method === 'GET' && !id) return reply(items);
  if (method === 'POST' && !id) {
    const item = { ...defaults, ...body, id: identifier() };
    items.push(item);
    return reply(item, 201);
  }
  if (!found) return missing();
  if (method === 'PATCH' && path.length === 2) {
    Object.assign(found, body);
    return reply(found);
  }
  if (method === 'DELETE' && path.length === 2) {
    items.splice(index, 1);
    return reply({}, 200);
  }
  return missing();
}
export function createFixtures(
  id: string,
  selected: string[] = Object.keys(components),
  map = components,
  reportStatus?: (id: string) => string,
) {
  let air: AirDevice[] = [
    fixtureAir('386af412', 'מטהר לדוגמה', 'סלון', 8),
    fixtureAir('786af400', 'מטהר נוסף', 'חדר עבודה', 22),
  ];
  const lighting = {
    name: 'תאורה לדוגמה',
    online: true,
    pending: false,
    seen: now(),
    state: { ...lamp },
    device: {
      id: 'demo-lamp',
      model: 'ceiling',
      firmware: 'demo',
      ip: '192.0.2.10',
      commands: ['cron_get', 'cron_add', 'cron_del'],
    },
    profiles: [] as Item[],
    schedules: [] as Item[],
    history: [],
    active_profile: null as string | null,
    health: { components: {} },
  };
  const switcher = {
    discovery: 'listening',
    storage_error: false,
    devices: [structuredClone(switchDevice)],
    alerts: [],
  };
  const climate = {
    devices: [structuredClone(climateDevice)],
    schedules: [] as Item[],
    groups: [] as Item[],
    display: { theme: 'system', layout: 'cards', size: 'normal', sort: 'manual', order: [], network: null },
    timers: [30, 45, 60, 120],
    discovery: null,
    health: { running: true, components: {} },
    history: [],
  };
  const cameras: CameraFixture[] = ['כניסה לדוגמה', 'חצר לדוגמה', 'מחסן לדוגמה'].map((name, n) => ({
    id: String(n + 1).padStart(24, '0'),
    name,
    alias: '',
    room: '',
    layoutId: String(n + 1).padStart(24, '0'),
  }));
  let timer: { delay: unknown }[] = [];
  let preview: typeof lamp | null = null;
  const switchPlans: Slot[] = [];
  const dreame: Omit<DreameShortcutSnapshot, 'cleaningScope'> & { cleaningScope: 'all' | null } = {
    device: { id: dreameShortcutFixtureId, name: 'שואב לדוגמה' },
    phase: 'idle',
    connection: 'online',
    battery: 83,
    cleaningScope: null,
    workActive: false,
    canCancel: false,
  };
  const dreameCsrf = randomUUID();
  const dreameReceipts = new Map<string, unknown>();
  const eventSnapshot = () =>
    id === 'lighting' ? lighting : id === 'climate' ? climate : id === 'switcher' ? switcher : null;
  function hubReply(p: string[], method: string): Reply {
    if (method !== 'GET') return reply({ error: 'devReadOnly' }, 403);
    if (p.join('/') === 'v1/system/status')
      return reply({
        apiVersion: 1,
        apps: Object.values(map).map(c => ({
          id: c.id,
          label: c.label,
          port: c.port,
          url: c.origin + c.page,
          status: selected.includes(c.id) ? (reportStatus?.(c.id) ?? 'ready') : 'stopped',
          active: null,
          previous: null,
          desired: null,
          processId: null,
          startedAt: null,
          checkedAt: null,
          reason: null,
          inMaintenance: false,
          recovery: null,
        })),
      });
    if (['v1/system/events', 'v1/system/backups', 'v1/system/operations'].includes(p.join('/'))) return reply([]);
    return missing();
  }
  function aircareReply(p: string[], method: string, body: Body): Reply {
    if (p[0] === 'xiaomi')
      return method === 'GET' && p.length === 1 ? reply({ attempt: null }) : reply({ detail: 'devUnsupported' }, 403);
    if (p[0] !== 'devices') return missing();
    if (p.length === 1 && method === 'GET') {
      air.forEach(d => {
        if (d.availability === 'online') d.checkedAt = now();
      });
      return reply({ devices: air });
    }
    if (p.length === 1 && method === 'POST') {
      const d = fixtureAir(identifier().slice(0, 8), String(body.name || 'מטהר לדוגמה'), String(body.room || ''), 12);
      air.push(d);
      return reply(d, 201);
    }
    const d = air.find(d => d.id === p[1]);
    if (!d) return missing();
    if (p.length === 2 && method === 'DELETE') {
      air = air.filter(item => item !== d);
      return reply(null, 204);
    }
    if (p.length === 2 && method === 'PATCH') {
      d.name = String(body.name || d.name);
      d.room = String(body.room || '');
      return reply(d);
    }
    if (p[2] === 'history' && method === 'GET')
      return reply({
        samples: Array.from({ length: 15 }, (_, i) => ({ time: now() - (14 - i) * 60, pm25: 8 + ((i * 7) % 11) })),
      });
    if (p[2] === 'refresh' && method === 'POST') {
      d.checkedAt = now();
      return reply(d);
    }
    if (
      p[2] === 'command' &&
      method === 'POST' &&
      d.controls.includes(body.field) &&
      ['boolean', 'number'].includes(typeof body.value)
    ) {
      d.values[body.field] = body.value;
      d.checkedAt = now();
      return reply({ outcome: verified() });
    }
    return missing();
  }
  function lightingReply(p: string[], method: string, body: Body): Reply {
    if (p[0] !== 'lighting') return missing();
    const q = p.slice(1);
    if (q[0] === 'overview' && method === 'GET') return reply(lighting);
    if (q[0] === 'devices' && q[1] === lighting.device.id) {
      if (q[2] === 'state' && method === 'PATCH') {
        Object.assign(lighting.state, body);
        return reply({ ...success(), state: lighting.state });
      }
      if (q[2] === 'timer' && ['GET', 'POST'].includes(method)) {
        if (method === 'POST') timer = body.minutes ? [{ delay: body.minutes }] : [];
        return reply({ timers: timer, verified: true, outcome: verified() });
      }
    }
    if (q[0] === 'preview' && method === 'POST') {
      if (!preview) preview = { ...lighting.state };
      Object.assign(lighting.state, body);
      return reply({ ...success(), token: 'demo-preview', state: lighting.state });
    }
    if (q[0] === 'preview' && method === 'DELETE' && preview) {
      lighting.state = preview;
      preview = null;
      return reply({ ...success(), state: lighting.state });
    }
    if (q[0] === 'profiles' && q[2] === 'apply' && method === 'POST') {
      const profile = lighting.profiles.find(item => item.id === q[1]);
      if (!profile) return missing();
      Object.assign(lighting.state, profile.action);
      lighting.active_profile = profile.id;
      return reply(success());
    }
    if (q[0] === 'profiles' && q[1] === 'capture' && method === 'POST') {
      const item = {
        id: identifier(),
        name: String(body.name || 'פרופיל לדוגמה'),
        favorite: false,
        icon: 'sun',
        action: { ...lighting.state },
      };
      lighting.profiles.push(item);
      return reply(item, 201);
    }
    if (q[0] === 'schedules' && q[2] === 'skip' && method === 'POST') {
      const item = lighting.schedules.find(item => item.id === q[1]);
      if (!item) return missing();
      item.skipping = !item.skipping;
      return reply(item);
    }
    if (q[0] === 'profiles')
      return collection(lighting.profiles, q, method, body, { favorite: false, icon: 'sun', action: {} });
    if (q[0] === 'schedules')
      return collection(lighting.schedules, q, method, body, { ...ruleDefaults, profile: null, action: null });
    return missing();
  }
  function switcherReply(p: string[], method: string, body: Body): Reply {
    if (method === 'GET' && p[0] === 'devices' && p.length === 1) return reply(switcher);
    if (method === 'GET' && p[0] === 'summary') return reply({ ...success(), ...switcher });
    if (method === 'GET' && p[0] === 'history') return reply([]);
    if (p[0] === 'devices' && p[1] === switchDevice.id) {
      const [d] = switcher.devices;
      if (!d) return missing();
      if (p[2] === 'power' && method === 'POST') {
        d.state = body.on ? 'on' : 'off';
        d.watts = body.on ? 1500 : 0;
        return reply(success());
      }
      if (p[2] === 'preferences' && method === 'PATCH') {
        for (const key of ['alias', 'room', 'favorite']) if (Object.hasOwn(body, key)) d[key] = body[key];
        return reply(success());
      }
      if (p[2] === 'state' && method === 'GET') return reply({ state: d.state });
      if (p[2] === 'auto-shutdown' || p[2] === 'auto_shutdown') {
        if (method === 'PATCH') d.auto_seconds = body.minutes * 60;
        return reply({ seconds: d.auto_seconds, ...success() });
      }
      if (p[2] === 'schedules') {
        const revision = '000000000000000000000000';
        if (method === 'GET') return reply({ items: switchPlans, revision, read_at: now() });
        if (body.revision !== revision) return reply({ detail: 'schedule_changed' }, 409);
        const index = switchPlans.findIndex(slot => slot.id === p[3]);
        const plan = switchPlans[index];
        if (method === 'POST' && !p[3]) {
          const id = Array.from({ length: 16 }, (_, n) => String(n)).find(
            id => !switchPlans.some(slot => slot.id === id),
          );
          if (id === undefined) return missing();
          switchPlans.push({
            id,
            start: body.start,
            end: body.end,
            days: body.days,
            start_at: null,
            end_at: null,
            editable: true,
            enabled: true,
          });
        } else if (!plan) return missing();
        else if (method === 'PATCH')
          Object.assign(
            plan,
            Object.fromEntries(
              Object.entries(body).filter(([key]) => ['start', 'end', 'days', 'enabled'].includes(key)),
            ),
          );
        else if (method === 'DELETE') switchPlans.splice(index, 1);
        else return missing();
        d.schedule_summary.active = switchPlans.filter(slot => slot.enabled).length;
        return reply(success());
      }
    }
    return missing();
  }
  function climateReply(p: string[], method: string, body: Body): Reply {
    if (p[0] === 'overview' && method === 'GET') return reply(climate);
    if (p[0] === 'display' && method === 'PUT') {
      Object.assign(climate.display, body);
      return reply(climate.display);
    }
    if (p[0] === 'timers' && method === 'PUT') {
      climate.timers = (body.minutes as number[]).toSorted((a, b) => a - b);
      return reply({});
    }
    if (p[0] === 'devices' && p[1] === climateDevice.id) {
      const d = climate.devices[0];
      if (!d) return missing();
      if (p[2] === 'state' && method === 'PATCH') {
        Object.assign(d.state, body);
        return reply({ device: d.id, ...success() });
      }
      if (p[2] === 'timer' && method === 'PATCH') {
        const minutes = Number(body.minutes);
        if (minutes) Object.assign(d.state, { power: 1 });
        d.off_at = minutes ? now() + minutes * 60 : null;
        return reply({ device: d.id, ...success() });
      }
      if (p[2] === 'auto-off' && method === 'PUT') {
        d.auto_off = body.minutes;
        return reply(d);
      }
      if (p.length === 2 && method === 'PATCH') {
        for (const key of ['name', 'area', 'favorite']) if (Object.hasOwn(body, key)) d[key] = body[key];
        return reply(d);
      }
      if (p.length === 2 && method === 'DELETE') {
        climate.devices.length = 0;
        return reply({});
      }
    }
    if (p[0] === 'schedules')
      return collection(climate.schedules, p, method, body, {
        ...ruleDefaults,
        devices: [],
        action: {},
        next_action: null,
      });
    if (p[0] === 'groups') return collection(climate.groups, p, method, body, { actions: {} });
    return missing();
  }
  function cameraReply(p: string[], method: string, body: Body, url: URL): Reply {
    if (method === 'GET' && p[0] === 'cameras' && p.length === 1)
      return reply({
        cameras: cameras
          .filter(
            camera => !url.searchParams.has('homeShortcut') || url.searchParams.get('homeShortcut') === camera.layoutId,
          )
          .map(camera => ({ ...camera, membership: ['go2rtc'], go2rtcAvailable: true })),
        go2rtcAvailable: true,
        inventoryAvailable: true,
        sources: { go2rtc: 'fresh', xiaomi: 'empty' },
      });
    if (method === 'GET' && p[0] === 'device-capabilities')
      return reply({
        inventoryAvailable: true,
        devices: cameras.map(c => ({ id: c.id, recordings: false, direct: false })),
      });
    if (p[0] === 'cameras' && p[2] === 'presentation' && method === 'PATCH') {
      const c = cameras.find(c => c.id === p[1]);
      if (!c) return missing();
      for (const key of ['alias', 'room'] as const) if (typeof body[key] === 'string') c[key] = body[key];
      return reply(c);
    }
    return missing();
  }
  function dreameReply(p: string[], method: string, body: Body, url: URL): Reply {
    // The full app still has its built-in demo. These requests mutate only the
    // in-memory robot used by the Hub fixture and never contact a bridge.
    if (
      method === 'GET' &&
      p.join('/') === 'v1/session' &&
      url.searchParams.get('homeShortcut') === dreameShortcutFixtureId
    ) {
      return reply({ apiVersion: 1, snapshot: dreame, csrf: dreameCsrf });
    }
    if (p[0] === 'v1' && p[1] === 'commands') {
      const wanted = p[2];
      if (method === 'GET' && p.length === 3 && wanted && dreameIdentity(wanted)) {
        return dreameReceipts.has(wanted) ? reply(dreameReceipts.get(wanted)) : missing();
      }
      if (method === 'POST' && p.length === 2 && body?.deviceId === dreameShortcutFixtureId) {
        try {
          const intent = readDreameIntent({ id: body.id, issuedAt: body.issuedAt, kind: body.command?.kind });
          const { cleaningScope, ...shown } = dreame;
          const allowed = dreameShortcutActions(cleaningScope ? { ...shown, cleaningScope } : shown);
          if (!allowed.includes(intent.kind)) return reply({ detail: 'commandConflict' }, 409);
          dreame.phase = phaseAfter[intent.kind];
          dreame.workActive = dreame.canCancel = ['cleaning', 'paused'].includes(dreame.phase);
          dreame.cleaningScope = dreame.workActive ? 'all' : null;
          const receipt = { id: intent.id, status: 'verified' };
          dreameReceipts.set(intent.id, receipt);
          if (dreameReceipts.size > 32) dreameReceipts.delete(dreameReceipts.keys().next().value ?? '');
          return reply(receipt);
        } catch {
          return reply({ detail: 'invalidCommand' }, 400);
        }
      }
    }
    return missing();
  }
  const replies = new Map([
    ['hub', hubReply],
    ['aircare', aircareReply],
    ['lighting', lightingReply],
    ['switcher', switcherReply],
    ['climate', climateReply],
    ['camera', cameraReply],
    ['dreame', dreameReply],
  ]);
  function handle(method: string, url: URL, body: Body = {}): Reply {
    const path = url.pathname.split('/').filter(Boolean);
    if (url.pathname === '/health' || url.pathname === '/health/homehub')
      return reply(
        id === 'camera'
          ? {
              service: 'camera-hub',
              ready: false,
              go2rtc: { available: false, streamsReadable: false },
              device: { issue: 'missingExecutable', sessions: 0, processes: 0 },
            }
          : { service: id, running: true, ready: true, dev: true },
      );
    if (path[0] !== 'api') return missing();
    const p = path.slice(1);
    return replies.get(id)?.(p, method, body, url) ?? missing();
  }
  return { handle, eventSnapshot };
}
