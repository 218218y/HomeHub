import { layouts, sizes, sorts, type Display } from './api';

// Through the gateway one service answers many devices, so each keeps its own view in its
// browser. The theme has its own owner, and the network belongs to the service.
type DeviceDisplay = Partial<Pick<Display, 'layout' | 'size' | 'sort' | 'order'>>;
const key = 'climate.device-display.v1';
const orderLimit = 256;

export function parseDeviceDisplay(raw: string | null): DeviceDisplay {
  let saved: Record<string, unknown>;
  try {
    saved = Object(JSON.parse(raw ?? '{}'));
  } catch {
    return {};
  }
  const layout = layouts.find(value => value === saved.layout);
  const size = sizes.find(value => value === saved.size);
  const sort = sorts.find(value => value === saved.sort);
  const order =
    Array.isArray(saved.order) && saved.order.length <= orderLimit
      ? saved.order.filter(id => typeof id === 'string')
      : undefined;
  return { ...(layout && { layout }), ...(size && { size }), ...(sort && { sort }), ...(order && { order }) };
}

export function readDeviceDisplay(): DeviceDisplay {
  try {
    return parseDeviceDisplay(localStorage.getItem(key));
  } catch {
    return {};
  }
}

/** Without storage the choice still holds until the page closes. */
export function saveDeviceDisplay(display: DeviceDisplay) {
  try {
    localStorage.setItem(key, JSON.stringify(display));
  } catch {
    /* Private browsing or a full store. */
  }
}
