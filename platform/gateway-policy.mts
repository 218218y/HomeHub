import type { Registry } from './runtime-contract.mts';

const segment = '[A-Za-z0-9_.:%-]+';
const cameraId = '[a-f0-9]{24}';
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
// Exclusion endpoints use Axum Path<(Uuid, i64)>. Unlike legacy routes,
// accept only canonical UUIDs and signed 64-bit decimal floor IDs.
const dreamePlans =
  '/api/v1/devices/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/maps/(0|-?[1-9][0-9]{0,18})/(?:exclusion-(?:plans|run)|pass-presets)';
const dreameNativeShortcuts =
  '/api/v1/devices/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/native-shortcuts(?:/([1-9][0-9]{0,9}))?';
const dreameAliases = '/api/v1/devices/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/shortcut-aliases';
const dreameMapRefresh = '/api/v1/devices/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/map-refresh';
const dreameAttention =
  '/api/v1/devices/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/attention/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/acknowledge';
const dreameFloor = (match: RegExpExecArray) => {
  const floor = BigInt(match[1]!); // the route already matched the decimal capture
  return floor >= -(1n << 63n) && floor < 1n << 63n;
};
type Route = readonly [RegExp, readonly string[], ((match: RegExpExecArray) => boolean)?];
type AppPolicy = {
  page: string;
  read: Route[];
  control: Route[];
  headers: string[];
  /** Headers that only an account with control may send. */
  controlHeaders?: string[];
  /** The one address that receives a file larger than an ordinary request. */
  upload?: { path: RegExp; limit: number };
  cookie?: string;
  socket?: string;
};
const route = (pattern: string, methods = 'GET HEAD', validate?: (match: RegExpExecArray) => boolean): Route => {
  const expression = new RegExp('^(?:' + pattern + ')$');
  return validate ? [expression, methods.split(' '), validate] : [expression, methods.split(' ')];
};
const file = '/assets/[A-Za-z0-9_.-]+';

// The site is the way into the house, so an account with control reaches here everything that the pages
// of an application do at home. What stays out is what no page asks for: health and schema addresses, and
// the requests that the services of this computer send each other. tests/gateway-routes.test.mjs lists them.
const policy = {
  camera: {
    page: '/cameras/',
    read: [
      route('/cameras/(?:recordings/)?|/favicon\\.svg|/health|' + file),
      route('/api/(?:cameras(?:/presentation)?|device-capabilities)'),
      route('/api/devices/' + cameraId + '/(?:session|events|event-image|archive(?:/\\d{1,10})?)'),
      route('/api/devices/' + cameraId + '/archive/\\d{1,10}', 'POST'),
      route('/api/devices/' + cameraId + '/fast-videos(?:/' + uuid + ')?'),
    ],
    control: [
      route(
        '/api/devices/' + cameraId + '/(?:step|angle|angles|control|quality|talk|power|settings|locate|catalog-warmup)',
        'POST',
      ),
      route('/api/devices/' + cameraId + '/(?:power|settings|angles(?:/[a-f0-9]{24})?)', 'GET'),
      route('/api/devices/' + cameraId + '/fast-videos', 'POST'),
      route('/api/live-recordings/' + cameraId + '/(?:start|follow|stop|status|ticket|release)', 'POST'),
      route('/api/live-recordings/download/' + uuid, 'GET'),
      route('/api/cameras/' + cameraId + '/presentation', 'PATCH'),
      route('/api/cameras/' + cameraId + '/live-network'),
      route('/api/xiaomi-account'),
      route('/api/xiaomi-account/(?:signin|preview|import|refresh|saved/[a-f0-9]{64}/refresh)', 'POST'),
      route('/api/xiaomi-account/saved/[a-f0-9]{64}', 'DELETE'),
    ],
    socket: '/stream',
    headers: ['x-camera-action'],
    controlHeaders: ['x-camera-capture-tab'],
  },
  dreame: {
    page: '/',
    cookie: 'dreame_local',
    headers: ['x-dreame-csrf'],
    upload: { path: new RegExp('^/api/v1/devices/' + segment + '/voice/custom$'), limit: 16 * 1024 * 1024 },
    read: [
      route('/|/health|/favicon\\.svg|' + file),
      route(
        '/api/v1/(?:session|events|drive|cleaning-totals|history|history/' +
          segment +
          '/map|schedules|obstacles|obstacles/' +
          segment +
          '/photo|commands(?:/' +
          segment +
          ')?|maps/' +
          segment +
          '(?:/profiles)?|devices/' +
          segment +
          '/maps/' +
          segment +
          '/(?:view|shortcuts))',
      ),
      route(dreamePlans, 'GET HEAD', dreameFloor),
      route(dreameNativeShortcuts, 'GET HEAD', match => !match[1] || Number(match[1]) <= 0xffffffff),
      route(dreameAliases),
      route('/api/v1/devices/' + segment + '/cleaning-defaults'),
    ],
    control: [
      route(
        '/api/v1/(?:login|logout|device|default-device|drive|commands(?:/' +
          segment +
          ')?|devices/' +
          segment +
          '/maps/' +
          segment +
          '/(?:view|shortcuts))',
        'POST',
      ),
      route(dreamePlans, 'POST', dreameFloor),
      route(dreameNativeShortcuts, 'POST', match => !match[1]),
      route(dreameAliases, 'POST'),
      route('/api/v1/devices/' + segment + '/cleaning-defaults', 'POST'),
      route(dreameMapRefresh, 'POST'),
      route(dreameAttention, 'POST'),
      route('/api/v1/diagnostics(?:/(?:camera|hardware))?|/api/v1/devices/' + segment + '/voice'),
      route('/api/v1/devices/' + segment + '/voice/(?:official|custom)', 'POST'),
      // What the robot's camera shows is behind a code, so an account that only views does not get it.
      route('/api/v1/camera(?:/talk/' + segment + ')?', 'POST'),
      route('/api/v1/camera/(?:photos(?:/' + segment + ')?|video/' + segment + ')'),
    ],
  },
  climate: {
    page: '/',
    cookie: 'tadiran_climate_session',
    socket: '/api/events',
    headers: ['x-climate-client'],
    read: [
      route('/|/climate-icon\\.png|/climate\\.webmanifest|' + file),
      route('/api/(?:overview|health|devices(?:/' + segment + '(?:/capabilities)?)?|schedules(?:/history)?|groups)'),
    ],
    control: [
      route('/api/devices/' + segment + '/(?:state|timer)', 'PATCH'),
      route('/api/devices/' + segment + '/auto-off', 'PUT'),
      route('/api/devices/' + segment, 'PATCH DELETE'),
      route('/api/(?:power|discovery|groups|groups/' + segment + '/execute)', 'POST'),
      route('/api/groups/' + segment, 'PATCH DELETE'),
      route('/api/(?:display|timers)', 'PUT'),
      route('/api/diagnostics'),
      route('/api/backup', 'GET HEAD POST'),
      route('/api/(?:schedules|schedule-batch|schedules/' + segment + '/skip)', 'POST'),
      route('/api/schedules/' + segment, 'PATCH DELETE'),
    ],
  },
  lighting: {
    page: '/',
    cookie: 'yeelight_diagnostics',
    socket: '/api/events',
    headers: ['x-lighting-client'],
    read: [
      route('/|/app\\.(?:css|js)|/lamp\\.svg|/lighting\\.webmanifest|' + file),
      route('/api/lighting/(?:overview|devices(?:/' + segment + '(?:/capabilities|/timer)?)?|profiles|schedules)'),
    ],
    control: [
      route('/api/lighting/devices/' + segment + '/(?:state|main|ambient|name)', 'PATCH'),
      route(
        '/api/lighting/(?:devices/' +
          segment +
          '/(?:timer|flow|step|power-on-default)|discovery|backup|profiles/' +
          segment +
          '/apply|profiles(?:/capture)?|preview|schedules|schedules/' +
          segment +
          '/skip)',
        'POST',
      ),
      // A profile and its preview light the lamp as a state does, so whoever controls the lamp may keep one.
      route('/api/lighting/profiles/' + segment, 'PATCH DELETE'),
      route('/api/lighting/preview/' + segment, 'DELETE'),
      route('/api/lighting/schedules/' + segment, 'PATCH DELETE'),
      route('/api/lighting/backup'),
    ],
  },
  switcher: {
    page: '/',
    headers: ['x-switcher-client'],
    read: [
      route('/|/dashboard\\.js|/style\\.css|' + file),
      route('/api/(?:devices(?:/' + segment + '/(?:state|auto-shutdown|schedules|energy))?|summary|events|history)'),
    ],
    control: [
      route('/api/devices/' + segment + '/(?:power|schedules)', 'POST'),
      route('/api/devices/' + segment + '/(?:preferences|auto-shutdown)|/api/alerts/' + segment, 'PATCH'),
      route('/api/devices/' + segment + '/schedules/' + segment, 'PATCH PUT DELETE'),
      route('/api/backup', 'GET HEAD PUT'),
      route('/api/diagnostics'),
    ],
  },
  aircare: {
    page: '/',
    cookie: 'homehub_aircare',
    headers: ['x-aircare-client'],
    read: [route('/|/health|' + file), route('/api/devices(?:/[a-f0-9]{8}/history)?|/api/schedules')],
    control: [
      route('/api/devices(?:/[a-f0-9]{8}/(?:refresh|command))?|/api/schedules', 'POST'),
      route('/api/devices/[a-f0-9]{8}', 'PATCH DELETE'),
      // Signing in to the Xiaomi account that the purifiers belong to, and choosing them from it.
      route('/api/xiaomi'),
      route('/api/xiaomi(?:/password|/' + segment + '/(?:captcha|email/send|email/verify|refresh|import))?', 'POST'),
      route('/api/xiaomi/' + segment + '/(?:qr|captcha/\\d{1,4})'),
      route('/api/xiaomi/' + segment, 'DELETE'),
    ],
  },
} satisfies Record<string, AppPolicy>;

export type LanApp = keyof typeof policy;
export type GatewayTarget = LanApp | 'hub';
export type Account = { apps: readonly string[]; role: 'view' | 'control' };
export const lanApps = Object.keys(policy) as LanApp[];
const isLanApp = (id: string | undefined): id is LanApp => id !== undefined && Object.hasOwn(policy, id);
export const lanPath = (id: LanApp) => '/apps/' + id;
export const lanPage = (id: LanApp) => lanPath(id) + policy[id].page;

// Navigation aliases only, never an API or asset wildcard. The caller still
// enforces origin, session, and read-only methods before issuing a redirect.
export function canonicalAppPage(path: string, account: Account): string | null {
  const id = /^\/apps\/([a-z][a-z0-9-]*)\/?$/.exec(path)?.[1];
  if (isLanApp(id) && account.apps.includes(id) && path !== lanPage(id)) return lanPage(id);
  if (account.apps.includes('camera') && ['/apps/camera/cameras', '/apps/camera/cameras/recordings'].includes(path))
    return path + '/';
  return null;
}

export function requireGatewayPolicies(apps: Registry['apps']) {
  const declared = Object.entries(apps).filter(([, app]) => app.gateway === true);
  if (
    lanApps.length !== declared.length ||
    declared.some(([id, app]) => !isLanApp(id) || policy[id].page !== app.page)
  ) {
    throw new Error('Gateway permissions and entry pages must match the registered LAN applications.');
  }
}

// Why a signed-in account was refused a request to an application it holds, so
// the page can say so. It only describes the decision; it never changes it.
export function refusalReason(
  path: string,
  method: string | undefined,
  account: Account,
): 'viewOnly' | 'homeOnly' | null {
  const id = /^\/apps\/([a-z][a-z0-9-]{0,31})\//.exec(path)?.[1];
  if (!isLanApp(id) || !account.apps.includes(id)) return null;
  return appPolicy(path, method, { apps: account.apps, role: 'control' }) ? 'viewOnly' : 'homeOnly';
}

export function appPolicy(path: string, method: string | undefined, account: Account, upgrade = false) {
  const match = /^\/apps\/([a-z][a-z0-9-]{0,31})(\/.*)$/.exec(path);
  const id = match?.[1];
  const upstream = match?.[2];
  if (!isLanApp(id) || !upstream || !method || !account.apps.includes(id)) return null;
  const spec: AppPolicy = policy[id];
  const control = account.role === 'control';
  const allowed = upgrade
    ? method === 'GET' && spec.socket === upstream
    : [...spec.read, ...(control ? spec.control : [])].some(([pattern, methods, validate]) => {
        if (!methods.includes(method)) return false;
        const parsed = pattern.exec(upstream);
        return parsed !== null && (!validate || validate(parsed));
      });
  if (!allowed) return null;
  const headers = [...spec.headers, ...((control && spec.controlHeaders) || [])];
  return { id: id as GatewayTarget, mount: lanPath(id), upstream, spec, headers };
}

// The management page of the Hub, at the same addresses as on the home computer itself. It
// starts, stops and restores every application, so only an account that controls all of them has it.
export const managementPage = '/manage/';
const system = '/api/v1/system/';
const operationId = '[a-f0-9]{32}';
const componentName = '[a-z][a-z0-9-]{0,31}';
const management: AppPolicy = {
  page: managementPage,
  headers: ['x-homehub-client', 'prefer', 'idempotency-key'],
  read: [
    route(managementPage),
    route('/assets/(?:manage\\.(?:css|js)|floating-notice\\.css|presentation\\.js|theme\\.js|hub-[\\w-]{8,32}\\.js)'),
    route(
      system +
        '(?:status|events|problems|support|backups|devices|cluster/configuration|operations(?:/' +
        operationId +
        ')?)',
    ),
  ],
  control: [
    route(system + 'backups', 'POST'),
    route(system + 'backups/' + operationId + '/' + componentName + '/restore', 'POST'),
    route(system + 'apps/' + componentName + '/(?:start|stop|restart|rollback)', 'POST'),
    route(system + 'devices/' + operationId + '/remove', 'POST'),
    route(system + 'problems/seen/\\d{1,15}', 'POST'),
  ],
};
export const mayManage = (account: Account) =>
  account.role === 'control' && lanApps.every(id => account.apps.includes(id));

export function managementPolicy(path: string, method: string | undefined, account: Account) {
  if (!method || !mayManage(account)) return null;
  const allowed = [...management.read, ...management.control].some(
    ([pattern, methods]) => methods.includes(method) && pattern.test(path),
  );
  return allowed
    ? { id: 'hub' as GatewayTarget, mount: '', upstream: path, spec: management, headers: management.headers }
    : null;
}

// The schedules and rules of the home. The devices of one application belong to an account that may use it. A rule can
// name any device of the home, so rules are shown to, and changed by, an account that controls all of them.
const homeRules = '/api/v1/home-rules';
const rules: AppPolicy = {
  page: '/',
  headers: ['x-homehub-client'],
  read: [route(homeRules + '/[a-z]+/(?:schedules|devices)')],
  control: [route(homeRules + '/camera/settings/[a-f0-9]{24}'), route(homeRules + '/[a-z]+/schedules', 'POST')],
};
const ruleRoutes = [
  route(homeRules + '(?:/runs)?'),
  route(homeRules + '/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:/run)?', 'POST'),
];

export function homeRulesPolicy(path: string, method: string | undefined, account: Account) {
  if (!method || !path.startsWith(homeRules)) return null;
  const app = path.split('/')[4];
  const routes = isLanApp(app)
    ? account.apps.includes(app)
      ? [...rules.read, ...(account.role === 'control' ? rules.control : [])]
      : []
    : mayManage(account)
      ? ruleRoutes
      : [];
  return routes.some(([pattern, methods]) => methods.includes(method) && pattern.test(path))
    ? { id: 'hub' as GatewayTarget, mount: '', upstream: path, spec: rules, headers: rules.headers }
    : null;
}
