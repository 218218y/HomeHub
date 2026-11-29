const segment = '[A-Za-z0-9_.:%-]+';
const cameraId = '[a-f0-9]{24}';
const route = (pattern, methods = 'GET HEAD') => [new RegExp('^(?:' + pattern + ')$'), methods.split(' ')];
const file = '/assets/[A-Za-z0-9_.-]+';

const policy = {
  camera: {
    page: '/cameras/',
    read: [route('/cameras/(?:recordings/)?|/favicon\\.svg|/health|' + file),
      route('/api/(?:cameras|device-capabilities)'),
      route('/api/devices/' + cameraId + '/(?:session|archive(?:/\\d{1,10})?)'),
      route('/api/devices/' + cameraId + '/archive/\\d{1,10}', 'POST')],
    control: [route('/api/devices/' + cameraId + '/step', 'POST'),
      route('/api/cameras/' + cameraId + '/presentation', 'PATCH')],
    socket: '/stream', headers: ['x-camera-action'],
  },
  dreame: {
    page: '/', cookie: 'dreame_local', headers: ['x-dreame-csrf'],
    read: [route('/|/health|/favicon\\.svg|' + file),
      route('/api/v1/(?:session|events|history|history/' + segment + '/map|schedules|obstacles|obstacles/' + segment + '/photo|commands(?:/' + segment + ')?|maps/' + segment + '(?:/profiles)?|devices/' + segment + '/maps/' + segment + '/(?:view|shortcuts))')],
    control: [route('/api/v1/(?:commands(?:/' + segment + ')?|devices/' + segment + '/maps/' + segment + '/(?:view|shortcuts))', 'POST')],
  },
  climate: {
    page: '/', cookie: 'tadiran_climate_session', socket: '/api/events', headers: ['x-climate-client'],
    read: [route('/|/climate-icon\\.png|/climate\\.webmanifest|' + file),
      route('/api/(?:overview|health|devices(?:/' + segment + '(?:/capabilities)?)?|schedules(?:/history)?|groups)')],
    control: [route('/api/devices/' + segment + '/state', 'PATCH'), route('/api/(?:power|groups/' + segment + '/execute)', 'POST')],
  },
  lighting: {
    page: '/', cookie: 'yeelight_diagnostics', socket: '/api/events', headers: ['x-lighting-client'],
    read: [route('/|/app\\.(?:css|js)|/lamp\\.svg|/lighting\\.webmanifest|' + file),
      route('/api/lighting/(?:overview|devices(?:/' + segment + '(?:/capabilities|/timer)?)?|profiles|schedules)')],
    control: [route('/api/lighting/devices/' + segment + '/(?:state|main|ambient)', 'PATCH'),
      route('/api/lighting/(?:devices/' + segment + '/timer|profiles/' + segment + '/apply)', 'POST')],
  },
  switcher: {
    page: '/', headers: ['x-switcher-client'],
    read: [route('/|/dashboard\\.js|/style\\.css|' + file),
      route('/api/(?:devices(?:/' + segment + '/(?:state|auto-shutdown|schedules))?|summary|events|history)')],
    control: [route('/api/devices/' + segment + '/power', 'POST')],
  },
};

export const lanApps = Object.keys(policy);
export const lanPath = id => '/apps/' + id;
export const lanPage = id => lanPath(id) + policy[id].page;

export function appPolicy(path, method, account, upgrade = false) {
  const match = /^\/apps\/([a-z]+)(\/.*)$/.exec(path);
  if (!match || !account.apps.includes(match[1])) return null;
  const [, id, upstream] = match;
  const spec = policy[id];
  const allowed = upgrade ? method === 'GET' && spec.socket === upstream :
    [...spec.read, ...(account.role === 'control' ? spec.control : [])]
      .some(([pattern, methods]) => methods.includes(method) && pattern.test(upstream));
  return allowed ? { id, upstream, spec } : null;
}
