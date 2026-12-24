import {
  appMount,
  array,
  bool,
  decode,
  deviceClient,
  num,
  object,
  optionalOutcome,
  str,
  type CommandOutcome,
} from '../../../shared/ui/react/device-client.ts';

export const availability = {
  waiting: 'ממתין לקריאה',
  online: 'מחובר',
  offline: 'המטהר אינו זמין',
  needsAuthorization: 'נדרש חיבור מחדש',
  identityMismatch: 'נמצא מכשיר אחר בכתובת',
  unverified: 'תוצאת הפקודה לא אומתה',
  pendingVerification: 'ממתין לאימות מקומי',
  stale: 'המדידה אינה עדכנית',
};
const messages: Record<string, string> = {
  invalidInput: 'בדקו את הכתובת, האסימון ושם המטהר.',
  sessionExpired: 'רעננו את הדף ונסו שוב.',
  scheduleNotConfigured: 'טרם התקבל חיבור לסנכרון התזמונים.',
  scheduleConflict: 'התזמון השתנה במחשב אחר. רעננו וערכו שוב.',
  scheduleLimit: 'הגעתם למכסת התזמונים.',
  authorizationUnverified: 'המטהר לא החזיר תשובה מאומתת. בדקו את החיבור ואת האסימון של המטהר הזה.',
  alreadyRegistered: 'המטהר נמצא כבר ב־AirCare. אפשר לעדכן את החיבור מכרטיס המכשיר.',
  notFound: 'המטהר לא נמצא.',
  identityMismatch: 'המכשיר בכתובת הזו אינו המטהר שנבחר.',
  addressInUse: 'הכתובת משויכת למטהר אחר.',
  unsupportedModel: 'הדגם המדווח אינו מופיע ברשימת הדגמים שנבדקים כעת.',
  vaultUnavailable: 'לא ניתן לשמור את ההרשאה המוצפנת ב־Windows.',
  busy: 'פעולה אחרת עדיין מתבצעת.',
  deviceLimit: 'רשימת המטהרים מלאה.',
};
export const modeNames = ['אוטומטי', 'שינה', 'מועדף', 'דרגות'];
export const mount = appMount('aircare');
export const api = deviceClient(
  mount + '/api',
  { 'X-AirCare-Client': 'web' },
  {
    error: code => messages[code] ?? 'הפעולה לא הושלמה.',
    timeout: 35000,
    renew: async () => {
      await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
    },
  },
);
export type Device = {
  id: string;
  name: string;
  room: string;
  model: string;
  ip: string;
  availability: keyof typeof availability;
  checkedAt: number | null;
  lastMode?: number | null;
  values: Record<string, number | boolean>;
  controls: string[];
};
const isDevice = (item: unknown): item is Device =>
  object(item) &&
  [item.id, item.name, item.room, item.model, item.ip].every(str) &&
  typeof item.id === 'string' &&
  /^[a-f0-9]{8}$/.test(item.id) &&
  str(item.availability) &&
  Object.hasOwn(availability, item.availability) &&
  (item.checkedAt === null || num(item.checkedAt)) &&
  (item.lastMode === undefined ||
    item.lastMode === null ||
    (num(item.lastMode) && [0, 1, 2, 3].includes(item.lastMode))) &&
  object(item.values) &&
  Object.values(item.values).every(v => num(v) || bool(v)) &&
  array(item.controls, str);
export const overview = (value: unknown) =>
  decode<{ devices: Device[] }>(value, object(value) && array(value.devices, isDevice));
export const single = (value: unknown) => decode<Device>(value, isDevice(value));
export const outcome = (value: unknown) =>
  decode<{ outcome: CommandOutcome }>(
    value,
    object(value) && value.outcome !== undefined && optionalOutcome(value.outcome),
  );
