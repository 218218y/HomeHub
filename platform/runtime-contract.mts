import { isAbsolute } from 'node:path';
import { validComponentSchema } from './schema-contract.mts';
import type { ComponentSchema } from './schema-contract.mts';

export type ComponentId = string;
const enginePorts = ['go2rtc', 'rtsp', 'webrtc'];
const reserved = new Set([...enginePorts, 'all', 'platform', 'system', 'constructor', 'prototype']);

export interface RuntimeComponent extends ComponentSchema {
  label: string;
  adapter: 'node' | 'rust' | 'python';
  entry: string;
  page: string;
  health: string;
  service: string;
  liveness?: string;
  ready?: string;
  gateway?: boolean;
  installDefault?: boolean;
  home?: { summary: string; icon: string; art?: string; ltr?: boolean };
  build?: { script: string; versionModule: string };
}

export interface EnginePin {
  version: string;
  sha256: string;
}

export interface Engine extends EnginePin {
  entry: string;
  executable?: string;
  compatible?: EnginePin[];
}

export interface Registry {
  apiVersion: 1;
  apps: Record<ComponentId, RuntimeComponent> & { hub: RuntimeComponent };
  ports: Record<string, number> & { hub: number; camera: number; go2rtc: number; rtsp: number; webrtc: number };
  node: { version: string; sha256: string };
  go2rtc: Engine;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isComponentId = (value: unknown): value is ComponentId =>
  typeof value === 'string' &&
  /^[a-z][a-z0-9-]{0,31}$/.test(value) &&
  !reserved.has(value) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value);

export function componentSpec(registry: Registry, id: ComponentId): RuntimeComponent {
  const spec = Object.hasOwn(registry.apps, id) && registry.apps[id];
  if (!spec) throw new Error('Unknown component');
  return spec;
}

export function componentPort(registry: Registry, id: ComponentId): number {
  const port = Object.hasOwn(registry.ports, id) && registry.ports[id];
  if (!port) throw new Error('Missing component port');
  return port;
}

export function cameraEnginePin(engine: Engine, digest: string): EnginePin {
  const pin = [engine, ...(engine.compatible ?? [])].find(candidate => candidate.sha256 === digest);
  if (!pin) throw new Error('Camera package contains an unrecognized go2rtc executable');
  return { version: pin.version, sha256: pin.sha256 };
}

const route = (value: unknown) => typeof value === 'string' && /^\/(?!\/)[a-zA-Z0-9/_-]*$/.test(value);
const text = (value: unknown) => typeof value === 'string' && value.length > 0;
const filename = (value: unknown): value is string => typeof value === 'string' && /^[\w-][\w.-]*$/.test(value);
const tool = (value: unknown): value is Registry['node'] & Record<string, unknown> =>
  isObject(value) &&
  typeof value.version === 'string' &&
  /^\d+\.\d+\.\d+$/.test(value.version) &&
  typeof value.sha256 === 'string' &&
  /^[a-f0-9]{64}$/.test(value.sha256);

function component(value: unknown): value is RuntimeComponent {
  return (
    isObject(value) &&
    validComponentSchema(value) &&
    text(value.label) &&
    ['node', 'rust', 'python'].some(adapter => value.adapter === adapter) &&
    filename(value.entry) &&
    route(value.page) &&
    route(value.health) &&
    text(value.service) &&
    (value.liveness === undefined || route(value.liveness)) &&
    (value.ready === undefined || text(value.ready)) &&
    (value.gateway === undefined || typeof value.gateway === 'boolean') &&
    (value.installDefault === undefined || typeof value.installDefault === 'boolean') &&
    (value.home === undefined ||
      (isObject(value.home) &&
        text(value.home.summary) &&
        token(value.home.icon) &&
        (value.home.art === undefined || token(value.home.art)) &&
        (value.home.ltr === undefined || typeof value.home.ltr === 'boolean'))) &&
    (value.build === undefined ||
      (value.adapter === 'python' &&
        isObject(value.build) &&
        typeof value.build.script === 'string' &&
        /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.ps1$/.test(value.build.script) &&
        typeof value.build.versionModule === 'string' &&
        /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(value.build.versionModule)))
  );
}

const token = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value);

function port(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

export function runtimeRegistry(defaults: unknown, settings: unknown): Registry {
  if (!isObject(defaults) || defaults.apiVersion !== 1 || !tool(defaults.node) || !tool(defaults.go2rtc))
    throw new Error('Invalid runtime manifest');
  const { apps, go2rtc } = defaults;
  const entry = go2rtc.entry;
  if (!filename(entry)) throw new Error('Invalid runtime manifest');
  const compatible = go2rtc.compatible === undefined ? [] : go2rtc.compatible;
  if (
    !Array.isArray(compatible) ||
    compatible.length > 8 ||
    !compatible.every(tool) ||
    new Set([go2rtc.sha256, ...compatible.map(item => item.sha256)]).size !== compatible.length + 1 ||
    new Set([go2rtc.version, ...compatible.map(item => item.version)]).size !== compatible.length + 1
  ) {
    throw new Error('Invalid go2rtc compatibility pins');
  }
  if (
    !isObject(apps) ||
    !component(apps.hub) ||
    !component(apps.camera) ||
    Object.entries(apps).some(([id, spec]) => !isComponentId(id) || !component(spec))
  )
    throw new Error('Invalid component data manifest');
  if (!isObject(settings) || Object.keys(settings).some(key => key !== 'ports' && key !== 'go2rtcExecutable')) {
    throw new Error('Invalid or conflicting HomeHub ports');
  }
  const overrides = settings.ports === undefined ? {} : settings.ports;
  const executable = settings.go2rtcExecutable;
  if (
    !isObject(defaults.ports) ||
    !isObject(overrides) ||
    (executable !== undefined && (typeof executable !== 'string' || !isAbsolute(executable)))
  ) {
    throw new Error('Invalid or conflicting HomeHub ports');
  }
  const ports = { ...defaults.ports, ...overrides };
  const portNames = [...Object.keys(apps), ...enginePorts];
  if (
    Object.keys(ports).length !== portNames.length ||
    !portNames.every(name => port(ports[name])) ||
    new Set(Object.values(ports)).size !== portNames.length
  )
    throw new Error('Invalid or conflicting HomeHub ports');
  // Both maps have been checked for every key in the runtime contract.
  return {
    apiVersion: 1,
    node: defaults.node,
    ports: ports as Registry['ports'],
    apps: apps as Registry['apps'],
    go2rtc: {
      version: go2rtc.version,
      sha256: go2rtc.sha256,
      entry,
      ...(compatible.length && { compatible }),
      ...(executable && { executable }),
    },
  };
}
