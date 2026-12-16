import { appMount, array, bool, decode, gatewayRefusal, nullable, num, object, optionalOutcome, str } from '../../../shared/ui/react/device-client';
import type { CommandOutcome, Decoder } from '../../../shared/ui/react/device-client';

export type Action = Record<string, number>;
export type Device = {
  id: string; name: string; area: string; favorite: boolean; online: boolean; ip: string;
  version: number; firmware: string; last_seen: number | null; capabilities: string[];
  state: Record<string, number | string | boolean | undefined>;
};
export type Rule = {
  name: string; devices: string[]; action: Action; kind: 'weekly' | 'once' | 'range';
  time: string | null; end: string | null; at: string | null; days: number[];
  enabled: boolean; paused_until: string | null;
};
export type Schedule = Rule & { id: string; next: number | null; next_action: Action | null; skipping: boolean };
export type Group = { id: string; name: string; actions: Record<string, Action> };
export type Display = {
  theme: 'system' | 'dark' | 'light'; layout: 'cards' | 'list'; size: 'normal' | 'small' | 'large';
  sort: 'manual' | 'area' | 'favorite'; order: string[]; network: string | null;
};
export type Health = { running: boolean; components: Record<string, { state: string; last_progress?: number | null; failures?: number }> };
export type Overview = { devices: Device[]; schedules: Schedule[]; groups: Group[]; display: Display;
  discovery: { count: number; time: number } | null; health: Health | null; history: Receipt[] };
export type Result = { device: string; status: string; outcome?: CommandOutcome };
export type Receipt = Result & { id: string; schedule?: string; name: string; time: number; action: Action };
export type Diagnostic = {
  version: string; timezone: string; online: number;
  networks: { name: string; ip: string; broadcast: string }[];
};

export const mount = appMount('climate');

export async function api<T>(path: string, method = 'GET', body?: unknown, parse?: Decoder<T>): Promise<T> {
  const response = await fetch(mount + '/api' + path, {
    method, headers: { 'X-Climate-Client': 'web', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(gatewayRefusal(response.status, detail) ?? (typeof detail.detail === 'string' ? detail.detail : response.status === 403 && mount ? 'הפעולה אינה מורשית דרך האתר.' : response.status === 401 ? 'ההרשאה פגה. חזרו לדף הבית והתחברו מחדש.' : 'הפעולה לא הושלמה. בדקו את הנתונים ונסו שוב.'));
  }
  const value: unknown = await response.json();
  return parse ? parse(value) : value as T;
}

const action = (x: unknown): x is Action => object(x) && Object.values(x).every(num);
const device = (x: unknown): x is Device => object(x) && str(x.id) && str(x.name) && str(x.area) &&
  bool(x.favorite) && bool(x.online) && str(x.ip) && num(x.version) && str(x.firmware) &&
  nullable(x.last_seen, num) && array(x.capabilities, str) && object(x.state);
const schedule = (x: unknown): x is Schedule => object(x) && str(x.id) && str(x.name) &&
  array(x.devices, str) && action(x.action) && ['weekly', 'once', 'range'].some(kind => kind === x.kind) &&
  nullable(x.time, str) && nullable(x.end, str) && nullable(x.at, str) && array(x.days, num) &&
  bool(x.enabled) && nullable(x.paused_until, str) && nullable(x.next, num) && nullable(x.next_action, action) && bool(x.skipping);
const group = (x: unknown): x is Group => object(x) && str(x.id) && str(x.name) &&
  object(x.actions) && Object.values(x.actions).every(action);
const receipt = (x: unknown): x is Receipt => object(x) && str(x.id) && str(x.device) &&
  str(x.status) && str(x.name) && num(x.time) && action(x.action);
const health = (x: unknown): x is Health => object(x) && bool(x.running) && object(x.components) &&
  Object.values(x.components).every(item => object(item) && str(item.state));
const display = (x: unknown): x is Display => object(x) && ['system', 'dark', 'light'].some(theme => theme === x.theme) &&
  (x.layout === 'cards' || x.layout === 'list') && ['normal', 'small', 'large'].some(size => size === x.size) &&
  ['manual', 'area', 'favorite'].some(sort => sort === x.sort) && array(x.order, str) && nullable(x.network, str);
export const decodeOverview = (x: unknown): Overview => decode(x, object(x) && array(x.devices, device) &&
  array(x.schedules, schedule) && array(x.groups, group) && display(x.display) && array(x.history, receipt) && nullable(x.health, health) &&
  (x.discovery === null || (object(x.discovery) && num(x.discovery.count) && num(x.discovery.time))));
export const decodeResult = (x: unknown): Result => decode(x, object(x) && str(x.device) && str(x.status) && optionalOutcome(x.outcome));

export const modes = ['אוטומטי', 'קירור', 'ייבוש', 'אוורור', 'חימום'];
export const fans = ['אוטומטי', '1', '2', '3', '4', '5'];
export const days = ['ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳', 'א׳'];
export const sundayFirst = [6, 0, 1, 2, 3, 4, 5];
export const status: Record<string, string> = {
  verified: 'בוצע ואומת', unverified: 'הפקודה לא אומתה', offline: 'המזגן לא זמין',
  clean_reverted: 'הבקר איפס את פקודת הניקוי העצמי. הפעלת המחזור לא אומתה.',
  unsupported: 'הפעולה אינה נתמכת', sending: 'שולח פקודה', missed: 'המועד הוחמץ', unknown: 'התוצאה לא ידועה',
  canceled: 'בוטל', conflict: 'בוטל עקב התנגשות', skipped: 'דולג', superseded: 'הוחלף בפקודה חדשה יותר',
};

export function clock(stamp: number, date = false) {
  return new Intl.DateTimeFormat('he-IL', {
    timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(date ? { day: 'numeric', month: 'short' } : {}),
  }).format(stamp * 1000);
}
export function actionLabel(action?: Action | null) {
  if (!action) return '';
  if (action.power === 0) return 'כיבוי';
  return ['הפעלה', action.mode !== undefined && modes[action.mode], action.temperature !== undefined && `${action.temperature}°`]
    .filter(Boolean).join(' · ');
}
export function wallInput(date: Date) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(date);
  return parts.replace(' ', 'T');
}
