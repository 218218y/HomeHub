// What the Hub answers about the schedules and rules of an example home.
import { moment } from '../shared/contracts/home-rules.mts';

const now = Date.now();
const day = 86_400_000;
const wall = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', dateStyle: 'short' });
const date = offset => wall.format(now + offset * day);
const at = (offset, time) => moment(date(offset), time);
export const cameras = ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)];
const units = ['0123456789ab', '0123456789ac'];
const lamp = 'lamp-1';
const purifier = '12345678';
const plug = 'abcdef0123456789abcdef01';
const robot = '11111111-1111-4111-8111-111111111111';
const device = (id, name, values, can) => ({ id, name, online: true, values, can });
const cooling = ['power', 'mode', 'temperature', 'fan', 'vertical', 'horizontal', 'quiet', 'turbo', 'sleep'];
export const devices = {
  climate: [
    device(units[0], 'חדר לימוד', { power: false, room: 24, mode: 1 }, cooling),
    device(units[1], 'סלון', { power: true, room: 26, mode: 1 }, cooling),
  ],
  lighting: [
    device(lamp, 'מנורת הסלון', { main_power: true }, [
      'main_power',
      'main_brightness',
      'main_kelvin',
      'ambient_power',
    ]),
  ],
  aircare: [
    device(purifier, 'מטהר הסלון', { power: true, pm25: 12 }, ['power', 'mode', 'favoriteLevel', 'fanLevel', 'sound']),
  ],
  switcher: [device(plug, 'מיחם', { power: false, watts: 0 }, ['power', 'minutes'])],
  camera: cameras.map((id, index) => ({
    ...device(id, ['חצר', 'כניסה', 'חדר ילדים'][index], {}, [
      'power',
      'surveillance',
      'humanTracking',
      'detectPeople',
      'nightShot',
      'indicatorLight',
    ]),
    online: null,
  })),
  dreame: [device(robot, 'L20 Ultra', { phase: 'docked', battery: 100 }, ['run', 'childLock'])],
};
const schedule = (app, id, title, of, when, set, more = {}) => ({
  ...{ app, id, title, devices: of, enabled: true, when, set, next: null, manage: 'all', version: 'v1' },
  ...more,
});
export const schedules = {
  climate: [
    schedule(
      'climate',
      'c1',
      'קירור לשבת',
      units,
      { time: '08:00', days: 64 },
      { power: true, mode: 1, temperature: 24 },
      {
        ...{ end: '12:00', next: at(3, '08:00') },
      },
    ),
    schedule(
      'climate',
      'c2',
      'חימום בוקר',
      [units[0]],
      { time: '06:30', days: 31 },
      { power: true, mode: 4 },
      {
        enabled: false,
      },
    ),
  ],
  lighting: [
    schedule(
      'lighting',
      'l1',
      'תאורת ערב',
      [lamp],
      { time: '18:15', days: 127 },
      { main_power: true, main_brightness: 60 },
      {
        next: at(1, '18:15'),
      },
    ),
  ],
  aircare: [
    schedule('aircare', 'a1', 'מטהר בלילה', [purifier], { time: '23:30', days: 127 }, { power: true, mode: 1 }),
    schedule('aircare', 'a2', 'לפני אורחים', [purifier], { time: '16:00', date: date(-3) }, { power: true, mode: 0 }),
  ],
  switcher: [schedule('switcher', '1', 'מיחם', [plug], { time: '06:00', days: 31 }, { power: true }, { end: '06:30' })],
  dreame: [
    schedule('dreame', '3', 'L20 Ultra', [robot], { time: '10:00', days: 21 }, { run: 'start' }, { manage: 'none' }),
  ],
};
const step = (app, id, name, set) => ({ app, device: id, name, set });
const night = [
  step('camera', cameras[0], 'חצר', { humanTracking: true, nightShot: 'automatic' }),
  step('camera', cameras[1], 'כניסה', { humanTracking: true, nightShot: 'automatic' }),
];
const cool = [step('climate', units[1], 'סלון', { power: true, mode: 1, temperature: 24 })];
const id = digit => `${digit.repeat(8)}-1111-4111-8111-${digit.repeat(12)}`;
export const rules = [
  {
    id: id('1'),
    revision: 2,
    value: {
      name: 'מצלמות בלילה',
      enabled: true,
      when: { kind: 'time', time: '22:30', days: 127 },
      only: [{ kind: 'workdays', before: 120, after: 120, of: 'all', whole: true, place: 'jerusalem' }],
      do: night,
    },
  },
  {
    id: id('2'),
    revision: 1,
    value: {
      ...{ name: 'קירור כשחם בסלון', enabled: true, do: cool },
      when: {
        kind: 'state',
        minutes: 10,
        app: 'climate',
        device: units[1],
        name: 'סלון',
        field: 'room',
        op: 'above',
        value: 27,
      },
      only: [{ kind: 'hours', from: '08:00', to: '22:00' }],
    },
  },
  {
    id: id('3'),
    revision: 1,
    value: {
      ...{ name: 'מצלמות לשבת וחג', enabled: true, only: [] },
      when: { kind: 'rest', edge: 'before', minutes: 120, of: 'all', whole: true, place: 'jerusalem' },
      do: [step('camera', cameras[0], 'חצר', { humanTracking: false })],
    },
  },
];
export const runs = [
  {
    rule: id('1'),
    name: 'מצלמות בלילה',
    state: 'done',
    steps: night,
    outcomes: ['verified', 'unreachable'],
    at: at(-1, '22:30'),
    place: 'home',
  },
  {
    rule: id('2'),
    name: 'קירור כשחם בסלון',
    state: 'done',
    steps: cool,
    outcomes: ['verified'],
    at: at(-1, '14:05'),
    place: 'this',
  },
  {
    rule: id('1'),
    name: 'מצלמות בלילה',
    state: 'unreachable',
    steps: night,
    outcomes: null,
    at: at(-2, '22:30'),
    place: 'other',
  },
];
export const cameraFields = [
  { field: 'surveillance', value: true, choices: [] },
  { field: 'humanTracking', value: false, choices: [] },
  { field: 'detectPeople', value: true, choices: [] },
  { field: 'nightShot', value: 'automatic', choices: ['on', 'off', 'automatic'] },
  { field: 'indicatorLight', value: true, choices: [] },
];

/** The last camera does not turn and recognises nobody. */
const fieldsOf = key =>
  key === cameras[2]
    ? cameraFields.filter(({ field }) => !['humanTracking', 'detectPeople'].includes(field))
    : cameraFields;

/** Answers the page as the Hub does, and keeps what the page wrote. */
export async function answerHomeRules(page, { refuse, silent } = {}) {
  const written = [];
  const kept = { rules: structuredClone(rules), schedules: structuredClone(schedules) };
  await page.route('**/api/v1/home-rules**', async route => {
    const request = route.request();
    if (request.headers()['x-homehub-client'] !== 'home') return route.fulfill({ status: 403, json: {} });
    const [part = '', what, key] = new URL(request.url()).pathname.split('/').slice(4);
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      written.push({ part, what, body });
      if (refuse?.(part, body)) return route.fulfill({ json: refuse(part, body) });
      if (what === 'run') return route.fulfill({ json: { result: 'done', outcomes: ['verified'] } });
      if (what === 'schedules') {
        if (body.do === 'delete') kept.schedules[part] = kept.schedules[part].filter(row => row.id !== body.id);
        if (body.do === 'enable') kept.schedules[part].find(row => row.id === body.id).enabled = body.enabled;
        if (body.do === 'create')
          kept.schedules[part].push(
            schedule(part, body.key, body.value.title, body.value.devices, body.value.when, body.value.set),
          );
        return route.fulfill({ json: { result: 'saved' } });
      }
      kept.rules = kept.rules.filter(rule => rule.id !== part);
      if (body.value) kept.rules.push({ id: part, revision: body.revision + 1, value: body.value });
      return route.fulfill({ json: { result: 'saved' } });
    }
    if (!part) return route.fulfill({ json: { connected: true, rules: kept.rules } });
    if (part === 'runs') return route.fulfill({ json: runs });
    if (what === 'settings' && silent?.(key)) return route.fulfill({ status: 503, json: {} });
    if (what === 'settings') return route.fulfill({ json: fieldsOf(key) });
    return route.fulfill({ json: what === 'devices' ? devices[part] : (kept.schedules[part] ?? []) });
  });
  return { written, kept };
}
