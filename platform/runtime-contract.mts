import { isAbsolute } from 'node:path';
import { validComponentSchema } from './schema-contract.mts';
import type { ComponentSchema } from './schema-contract.mts';

export const componentIds = ['hub', 'camera', 'dreame', 'climate', 'lighting', 'switcher'] as const;
export type ComponentId = typeof componentIds[number];
type PortName = ComponentId | 'go2rtc' | 'rtsp' | 'webrtc';
const portNames: readonly PortName[] = [...componentIds, 'go2rtc', 'rtsp', 'webrtc'];

export interface RuntimeComponent extends ComponentSchema {
  label: string;
  adapter: 'node' | 'rust' | 'python';
  entry: string;
  page: string;
  health: string;
  service: string;
  liveness?: string;
  ready?: string;
}

export interface Engine {
  version: string;
  sha256: string;
  entry: string;
  executable?: string;
}

export interface Registry {
  apiVersion: 1;
  apps: Record<ComponentId, RuntimeComponent>;
  ports: Record<PortName, number>;
  node: { version: string; sha256: string };
  go2rtc: Engine;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isComponentId = (value: unknown): value is ComponentId => componentIds.some(id => id === value);

const route = (value: unknown) => typeof value === 'string' && /^\/(?!\/)[a-zA-Z0-9/_-]*$/.test(value);
const text = (value: unknown) => typeof value === 'string' && value.length > 0;
const filename = (value: unknown): value is string => typeof value === 'string' && /^[\w-][\w.-]*$/.test(value);
const tool = (value: unknown): value is Registry['node'] & Record<string, unknown> =>
  isObject(value) && typeof value.version === 'string' && /^\d+\.\d+\.\d+$/.test(value.version) &&
  typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256);

function component(value: unknown): value is RuntimeComponent {
  return isObject(value) && validComponentSchema(value) && text(value.label) &&
    ['node', 'rust', 'python'].some(adapter => value.adapter === adapter) && filename(value.entry) &&
    route(value.page) && route(value.health) && text(value.service) &&
    (value.liveness === undefined || route(value.liveness)) && (value.ready === undefined || text(value.ready));
}

function port(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

export function runtimeRegistry(defaults: unknown, settings: unknown): Registry {
  if (!isObject(defaults) || defaults.apiVersion !== 1 || !tool(defaults.node) ||
      !tool(defaults.go2rtc)) throw new Error('Invalid runtime manifest');
  const { apps, go2rtc } = defaults;
  const entry = go2rtc.entry;
  if (!filename(entry)) throw new Error('Invalid runtime manifest');
  if (!isObject(apps) || !componentIds.every(id => component(apps[id])) ||
      Object.keys(apps).some(id => !isComponentId(id))) throw new Error('Invalid component data manifest');
  if (!isObject(settings) || Object.keys(settings).some(key => key !== 'ports' && key !== 'go2rtcExecutable')) {
    throw new Error('Invalid or conflicting HomeHub ports');
  }
  const overrides = settings.ports === undefined ? {} : settings.ports;
  const executable = settings.go2rtcExecutable;
  if (!isObject(defaults.ports) || !isObject(overrides) ||
      (executable !== undefined && (typeof executable !== 'string' || !isAbsolute(executable)))) {
    throw new Error('Invalid or conflicting HomeHub ports');
  }
  const ports = { ...defaults.ports, ...overrides };
  if (Object.keys(ports).length !== portNames.length || !portNames.every(name => port(ports[name])) ||
      new Set(Object.values(ports)).size !== portNames.length) throw new Error('Invalid or conflicting HomeHub ports');
  // Both maps have been checked for every key in the runtime contract.
  return { apiVersion: 1, node: defaults.node, ports: ports as Registry['ports'],
    apps: apps as Registry['apps'], go2rtc: { version: go2rtc.version, sha256: go2rtc.sha256, entry,
      ...(executable && { executable }) } };
}
