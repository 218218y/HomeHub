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
export type Result = { device: string; status: string };
export type Receipt = Result & { id: string; schedule?: string; name: string; time: number; action: Action };
export type Diagnostic = {
  version: string; timezone: string; online: number;
  networks: { name: string; ip: string; broadcast: string }[];
};

export const mount = location.pathname.startsWith('/apps/climate/') ? '/apps/climate' : '';

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(mount + '/api' + path, {
    method, headers: { 'X-Climate-Client': 'web', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(typeof detail.detail === 'string' ? detail.detail : 'הפעולה לא הושלמה. בדקו את הנתונים ונסו שוב.');
  }
  return response.json();
}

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
