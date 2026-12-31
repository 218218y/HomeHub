// The settings that a camera keeps itself. A field always shows what the camera reported: a change is sent, the
// camera is read again, and only then the field moves.
import { createRef, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import {
  clockWithSeconds,
  isPercentage,
  isRecordingMode,
  validCameraObservations,
  type CameraObservations,
  type RecordingMode,
} from '../device-observations.mts';
import { followFormat, type FormatOutcome } from '../card-format.mts';
import { StorageControls, type StorageChange } from './storage-controls.tsx';
import { SurveillanceHours, type WindowChange } from './surveillance-window.tsx';
import { ObservationCards } from './camera-observations.tsx';
import { CameraRestart } from './camera-restart.tsx';
import { mountView } from './mounted-view.tsx';

const labels: Record<string, [string, string]> = {
  surveillance: [
    'ניטור ביתי (Home Surveillance)',
    'המצלמה מזהה תנועה ואנשים ושומרת אירועים. בכיבוי אין אירועים והתראות.',
  ],
  detectionSensitivity: ['רגישות הזיהוי', 'ככל שהרגישות גבוהה יותר, המצלמה מזהה גם תנועה עדינה'],
  alarmInterval: ['מרווח בין התראות', 'אחרי התראה, המצלמה ממתינה לפחות זמן זה לפני התראה נוספת'],
  detectPeople: ['זיהוי אנשים', 'אירוע נרשם כשמופיע אדם בתמונה'],
  detectMotion: ['זיהוי תנועה', 'אירוע נרשם בכל תנועה, גם של רכב, צל או ענפים'],
  detectPets: ['זיהוי חיות מחמד', 'אירוע נרשם כשמופיעה חיית מחמד בתמונה'],
  detectCrying: ['זיהוי בכי', 'אירוע נרשם כשנשמע בכי של תינוק'],
  detectSound: ['זיהוי קול', 'אירוע נרשם כשנשמע קול חזק או חריג ליד המצלמה'],
  motionTracking: ['מעקב אחר תנועה', 'המצלמה מסתובבת לבד אחרי מה שזז. אחר כך ייתכן שתביט לכיוון אחר.'],
  humanTracking: ['מעקב אחר אנשים', 'המצלמה מסתובבת לבד אחרי אדם. אחר כך ייתכן שתביט לכיוון אחר.'],
  indicatorLight: ['נורית חיווי', 'הנורית הקטנה שעל גוף המצלמה. כיבוי אינו מפסיק את הצילום.'],
  timeWatermark: ['חותמת תאריך ושעה', 'השעה נצרבת על התמונה, גם בהקלטות'],
  wideDynamicRange: ['טווח דינמי רחב', 'מאזן בין אזור בהיר לאזור חשוך, למשל מול חלון או שער פתוח'],
  lowLightColor: ['תמונה צבעונית בתאורה חלשה', 'שומר על צבע גם כשחשוך למחצה, במקום לעבור לשחור־לבן'],
  distortionCorrection: ['תיקון עיוות תמונה', 'מיישר קווים שנראים עקומים בשולי התמונה. שולי התמונה עשויים להיחתך מעט.'],
  aiFrame: ['מסגרת זיהוי', 'מצייר ריבוע סביב מה שהמצלמה זיהתה'],
  nightShot: ['ראיית לילה', 'תאורה שאינה נראית לעין, לצילום בחושך בשחור־לבן. אוטומטי מפעיל אותה כשמחשיך.'],
  imageRollover: ['סיבוב התמונה', 'הופך את התמונה כשהמצלמה מותקנת הפוך, למשל על התקרה'],
  hdrMode: ['HDR', 'מציג פרטים גם באזור מואר מאוד וגם באזור חשוך באותה תמונה'],
  dualHDR: ['HDR', 'מציג פרטים גם באזור מואר מאוד וגם באזור חשוך באותה תמונה'],
  cruiseActive: ['סיור אוטומטי', 'מצב הסיור במצלמה'],
  cruiseMinutes: ['מרווח בין סיורים', 'ניתן לשנות כשהסיור כבוי'],
  warningActive: ['אזהרה אוטומטית', 'מצב ההתראה במצלמה'],
  warningPattern: ['תאורת אזהרה', 'בחירת דפוס כשהאזהרה האוטומטית כבויה'],
  zoneActive: ['אזור זיהוי', 'זיהוי בחלק מהתמונה'],
  zoneOutline: ['מסגרת אזור הזיהוי', 'ניתן לשנות כשהאזור כבוי. המסגרת אינה מסתירה את התמונה'],
  petTracking: ['מעקב אחר בעלי חיים', 'מעקב אוטומטי במצלמה'],
  virtualFence: ['גדר וירטואלית', 'זיהוי חציית גבול'],
  powerFrequency: ['הפחתת הבהוב', 'אם רואים פסים זזים בתמונה, בחרו 50Hz, תדר החשמל בישראל'],
  speakerMute: ['השתקת רמקול', 'השתקת הרמקול במצלמה'],
  speakerVolume: ['עוצמת רמקול', 'עוצמת הרמקול הפיזי במצלמה'],
};
const optionLabels: Partial<Record<string, string>> = {
  on: 'פעיל',
  off: 'כבוי',
  automatic: 'אוטומטי',
  low: 'נמוכה',
  medium: 'בינונית',
  slowFlash: 'הבהוב איטי',
  steady: 'אור קבוע',
  high: 'גבוהה',
};

function choiceLabel(option: Option) {
  if (option.label === 'minutes')
    return option.value === 1 ? 'דקה אחת' : option.value === 2 ? 'שתי דקות' : `${option.value} דקות`;
  return optionLabels[option.label] ?? option.label;
}

const formatOutcomes: Record<FormatOutcome, string> = {
  formatted: 'הפרמוט הושלם. הכרטיס ריק וזמין להקלטה.',
  unchanged:
    'המצלמה לא ביצעה את הפרמוט, ומצב הכרטיס לא השתנה. הפעילו מחדש את המצלמה, המתינו שתחזור לרשת ונסו לפרמט שוב.',
  wasEmpty: 'הכרטיס זמין וכמעט ריק, אבל כך היה גם לפני הבקשה. לכן אי אפשר לדעת אם הוא פורמט שוב.',
  formatting: 'המצלמה עדיין מפרמטת את הכרטיס. השאירו אותה מחוברת לחשמל ורעננו בעוד כמה דקות.',
  unknown: 'לא התקבל מהמצלמה מצב שמאשר את הפרמוט. רעננו בעוד דקה ובדקו את מצב הכרטיס.',
};
/** The camera may have acted on a request that ended like this. */
const lostAnswers: readonly unknown[] = ['cameraSettingsUnverified', 'timedOut'];

type Value = boolean | number;
type Option = { value: number; label: string };
type TrackingRule = { setting: string; days: number; on: boolean; time: string };
type Schedule = { version: string; rules: TrackingRule[]; pending: boolean; conflict: boolean };
export type DeviceReply = {
  schedule?: Schedule;
  values?: Record<string, unknown>;
  writable?: string[];
  options?: Record<string, Option[]>;
  observations?: CameraObservations;
  storageActions?: string[];
  recordingModes?: RecordingMode[];
  storageTicket?: string;
  storageResult?: 'accepted' | 'verified';
  surveillanceWindowWritable?: boolean;
};
type Change = { setting: string; expected: Value } & ({ on: boolean } | { value: number });
type Field = { key: string; label: string; detail: string; value: Value; options: Option[]; writable: boolean };
type Host<Camera> = {
  allowed: (camera: Camera) => boolean;
  /** Whether this person may change the settings of the camera itself. */
  adjustable: (camera: Camera) => boolean;
  /** Whether hours of its recordings can become a short video. */
  hasFastVideos: (camera: Camera) => boolean;
  openFastVideos: (camera: Camera) => void;
  /** The settings that the camera reports now, or its answer to a change. */
  settings: (
    camera: Camera,
    signal: AbortSignal,
    change?: Change | StorageChange | WindowChange | { schedule: Pick<Schedule, 'version' | 'rules'> },
  ) => Promise<DeviceReply | undefined>;
  hasPower: (camera: Camera) => boolean;
  /** Whether the camera is on. */
  power: (camera: Camera, signal: AbortSignal) => Promise<boolean>;
  switchPower: (camera: Camera, on: boolean, expected: boolean) => Promise<void>;
};
type Session<Camera> = {
  camera: Camera;
  lifetime: AbortController;
  busy: boolean;
  power?: boolean | undefined;
  /** What the camera reported last. */
  observations: CameraObservations;
};
type View = {
  schedule: Schedule | undefined;
  name: string;
  adjustable: boolean;
  fastVideos: boolean;
  status: string;
  busy: boolean;
  fields: Field[];
  observations: CameraObservations;
  canEditWindow: boolean;
  storage: { storageActions?: string[]; recordingModes?: RecordingMode[]; storageTicket?: string };
  /** The switch of the camera, once it was read. It may have been read without an answer. */
  power: { on: boolean | undefined } | undefined;
};
type Actions = {
  saveSchedule: (version: string, rules: TrackingRule[]) => void;
  closed: () => void;
  refresh: () => void;
  change: (field: Field, value: Value) => void;
  storage: (change: StorageChange) => void;
  surveillance: (change: WindowChange) => Promise<boolean>;
  switchPower: (on: boolean) => void;
  fastVideos: () => void;
};

/** The settings of this camera that can be shown. A choice without the list it was made from cannot. */
function readFields(reply: DeviceReply | undefined) {
  return Object.entries(labels).flatMap(([key, [label, detail]]): Field[] => {
    const value = reply?.values?.[key];
    const offered = reply?.options?.[key];
    const writable = reply?.writable?.includes(key) === true;
    const field = { key, label, detail: writable ? detail : `${detail} · לקריאה בלבד`, writable };
    if (key === 'speakerVolume') return isPercentage(value) ? [{ ...field, value, options: [] }] : [];
    if (typeof value === 'boolean') return [{ ...field, value, options: [] }];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || !Array.isArray(offered)) return [];
    return offered.some(option => option.value === value) ? [{ ...field, value, options: offered }] : [];
  });
}

export function mountDeviceSettings<Camera extends { name: string }>(element: HTMLElement, host: Host<Camera>) {
  const dialog = createRef<HTMLDialogElement>();
  let current: Session<Camera> | undefined;
  const actions: Actions = {
    closed() {
      current?.lifetime.abort();
      current = undefined;
    },
    refresh: () => void load(current),
    saveSchedule: (version, rules) => void saveSchedule(version, rules),
    change: (field, value) => void change(field, value),
    storage: request => void updateStorage(request),
    surveillance: updateSurveillance,
    switchPower: on => void switchPower(on),
    fastVideos: () => valid(current) && host.openFastVideos(current.camera),
  };
  const blank: Omit<View, 'adjustable' | 'fastVideos'> = {
    name: '',
    schedule: undefined,
    status: '',
    busy: true,
    fields: [],
    observations: {},
    canEditWindow: false,
    storage: {},
    power: undefined,
  };
  const view = mountView(element, DeviceSettings, {
    ...blank,
    adjustable: false,
    fastVideos: false,
    dialog,
    actions,
  });

  const valid = (session: Session<Camera> | undefined): session is Session<Camera> =>
    session !== undefined && session === current && dialog.current?.open === true && host.allowed(session.camera);

  function hold(session: Session<Camera>, shown: Partial<View> = {}) {
    session.busy = true;
    view.update({ ...shown, busy: true });
  }

  async function saveSchedule(version: string, rules: TrackingRule[]) {
    const session = current;
    if (!valid(session) || session.busy || !host.adjustable(session.camera)) return;
    hold(session, { status: 'שומר תזמון…' });
    try {
      const reply = await host.settings(session.camera, session.lifetime.signal, { schedule: { version, rules } });
      if (!reply?.schedule) throw Error();
      if (valid(session)) view.update({ schedule: reply.schedule, status: '' });
    } catch {
      if (valid(session)) view.update({ status: 'שמירת התזמון לא אומתה. רעננו את ההגדרות לפני שינוי נוסף.' });
    } finally {
      if (valid(session)) {
        session.busy = false;
        view.update({ busy: false });
      }
    }
  }

  async function load(session: Session<Camera> | undefined) {
    if (!valid(session) || session.busy) return;
    const { camera, lifetime } = session;
    hold(session, { status: 'קורא הגדרות מהמצלמה…' });
    const [settings, power] = await Promise.allSettled([
      host.settings(camera, lifetime.signal),
      host.hasPower(camera) ? host.power(camera, lifetime.signal) : undefined,
    ]);
    if (!valid(session)) return;
    const reply = settings.status === 'fulfilled' ? settings.value : undefined;
    const fields = readFields(reply);
    const observations = validCameraObservations(reply?.observations) ? reply.observations : {};
    const problem =
      settings.status === 'rejected' ? (settings.reason as Error).message : 'לא התקבלו הגדרות שניתן לאמת במצלמה זו.';
    session.observations = observations;
    session.power = power.status === 'fulfilled' ? power.value : undefined;
    session.busy = false;
    view.update({
      busy: false,
      fields,
      schedule: reply?.schedule,
      observations,
      canEditWindow: reply?.surveillanceWindowWritable === true,
      storage: {
        storageActions: reply?.storageActions ?? [],
        recordingModes: reply?.recordingModes?.filter(isRecordingMode) ?? [],
        storageTicket: reply?.storageTicket ?? '',
      },
      status: fields.length || Object.keys(observations).length ? '' : problem,
      power: host.hasPower(camera) ? { on: session.power } : undefined,
    });
  }

  async function change(field: Field, value: Value) {
    const session = current;
    if (!valid(session) || session.busy) return;
    const { key: setting, value: expected } = field;
    hold(session);
    let problem = '';
    try {
      const wanted = typeof value === 'boolean' ? { on: value } : { value };
      const reply = await host.settings(session.camera, session.lifetime.signal, { setting, expected, ...wanted });
      if (reply?.values?.[setting] !== value) throw new Error('השינוי לא אומת במצלמה.');
    } catch (error) {
      problem = (error as Error).message;
    }
    if (!valid(session)) return;
    session.busy = false;
    await load(session);
    if (!valid(session)) return;
    if (problem) view.update({ status: problem });
    const part = (selector: string) => dialog.current?.querySelector<HTMLElement>(selector);
    (part(`[name="${setting}"]:enabled`) ?? part('#camera-device-settings-refresh'))?.focus({ preventScroll: true });
  }

  /** Shows the card while the camera works on it, and tells what became of it. */
  function followCard({ camera, lifetime, observations }: Session<Camera>): Promise<FormatOutcome> {
    view.update({
      ...blank,
      name: camera.name,
      status: 'הבקשה נשלחה. בודק בכרטיס אם הפרמוט בוצע, עד שתי דקות. השאירו את המצלמה מחוברת לחשמל.',
    });
    return followFormat(observations, {
      signal: lifetime.signal,
      async read() {
        const reply = await host.settings(camera, lifetime.signal);
        return validCameraObservations(reply?.observations) ? reply.observations : undefined;
      },
      seen: reading => view.update({ observations: reading }),
    }).catch(() => 'unknown');
  }

  /** Sends the request once, and returns what is known of its result. */
  async function sendStorage(session: Session<Camera>, change: StorageChange) {
    const format = change.action === 'format';
    try {
      const reply = await host.settings(session.camera, session.lifetime.signal, change);
      if (reply?.storageResult === 'verified') return 'המצלמה אישרה את שינוי ההגדרה.';
      if (reply?.storageResult !== 'accepted') throw new Error('לא התקבל אישור מהמצלמה.');
    } catch (error) {
      const { message, code } = error as Error & { code?: unknown };
      const lost = format && valid(session) && lostAnswers.includes(code);
      if (lost && (await followCard(session)) === 'formatted') return formatOutcomes.formatted;
      return message + ' בדקו את המצב לפני ניסיון נוסף.';
    }
    if (!format) return 'בקשת ההפעלה מחדש התקבלה. רעננו אחרי שהמצלמה תחזור לרשת.';
    return valid(session) ? formatOutcomes[await followCard(session)] : '';
  }

  async function updateStorage(change: StorageChange) {
    const session = current;
    if (!valid(session) || session.busy) return;
    hold(session, { status: 'שולח בקשה למצלמה…' });
    const message = await sendStorage(session, change);
    if (!valid(session)) return;
    session.busy = false;
    if (change.action === 'restart') {
      view.update({ ...blank, name: session.camera.name, status: message, busy: false });
      return;
    }
    await load(session);
    if (valid(session)) view.update({ status: message });
  }

  async function updateSurveillance(change: WindowChange) {
    const session = current;
    if (!valid(session) || session.busy) return false;
    hold(session, { status: 'שומר את שעות הניטור במצלמה…' });
    let verified = false;
    let status = '';
    try {
      const reply = await host.settings(session.camera, session.lifetime.signal, change);
      const start = reply?.observations?.surveillanceStart;
      const end = reply?.observations?.surveillanceEnd;
      verified = Boolean(
        start &&
        end &&
        clockWithSeconds(start) === clockWithSeconds(change.value.start) &&
        clockWithSeconds(end) === clockWithSeconds(change.value.end),
      );
    } catch (error) {
      status = (error as Error).message;
    }
    if (!valid(session)) return false;
    session.busy = false;
    await load(session);
    if (!valid(session)) return false;
    view.update({
      status: verified
        ? 'שעות הניטור נשמרו ואומתו במצלמה.'
        : (status || 'שמירת שתי השעות לא אומתה.') + ' בדקו את החלון המדווח לפני שמירה נוספת.',
    });
    return verified;
  }

  async function switchPower(on: boolean) {
    const session = current;
    if (!valid(session) || session.busy || session.power === undefined) return;
    hold(session);
    try {
      await host.switchPower(session.camera, on, session.power);
    } finally {
      session.busy = false;
      await load(session);
    }
  }

  return {
    open(camera: Camera) {
      if (!host.allowed(camera) || dialog.current?.open) return;
      current = { camera, lifetime: new AbortController(), busy: false, observations: {} };
      const adjustable = host.adjustable(camera);
      view.update({
        ...blank,
        name: camera.name,
        busy: adjustable,
        adjustable,
        fastVideos: host.hasFastVideos(camera),
      });
      dialog.current?.showModal();
      if (adjustable) void load(current);
    },
    close: () => dialog.current?.close(),
  };
}

const detection = new Set([
  'surveillance',
  'detectionSensitivity',
  'alarmInterval',
  'humanTracking',
  'motionTracking',
  'detectPeople',
  'detectMotion',
  'detectPets',
  'detectCrying',
  'detectSound',
  'aiFrame',
]);
const patrol = new Set([
  'cruiseActive',
  'cruiseMinutes',
  'warningActive',
  'warningPattern',
  'zoneActive',
  'zoneOutline',
  'petTracking',
  'virtualFence',
]);
const sections = [
  { heading: 'סיור, אזורים והתרעות', icon: 'event', matches: (field: Field) => patrol.has(field.key) },
  { heading: 'זיהוי ומעקב', icon: 'event', matches: (field: Field) => detection.has(field.key) },
  { heading: 'שמע', icon: 'volume', matches: (field: Field) => field.key === 'speakerMute' },
  {
    heading: 'תמונה ותצוגה',
    icon: 'camera',
    matches: (field: Field) =>
      !patrol.has(field.key) &&
      !detection.has(field.key) &&
      field.key !== 'speakerVolume' &&
      field.key !== 'speakerMute',
  },
];

function TrackingSchedule({
  schedule,
  fields,
  busy,
  actions,
}: {
  schedule: Schedule | undefined;
  fields: Field[];
  busy: boolean;
  actions: Actions;
}) {
  const available = fields.filter(f => f.writable && ['humanTracking', 'motionTracking'].includes(f.key));
  const [time, setTime] = useState('08:00');
  const [days, setDays] = useState(127);
  const [setting, setSetting] = useState(available[0]?.key ?? '');
  const [on, setOn] = useState(false);
  if (!available.length && !schedule?.rules.length) return null;
  const duplicate = schedule?.rules.some(r => r.time === time);
  const week = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
  return (
    <details className="tracking-plan">
      <summary>תזמוני מעקב {schedule?.rules.length ? ' · ' + schedule.rules.length : ''}</summary>
      {!schedule ? (
        <p>תזמונים דורשים שירות סנכרון מעודכן וחיבור לבית.</p>
      ) : (
        <>
          <p>לפי שעון ישראל. דרוש מחשב מחובר בזמן הביצוע.</p>
          {schedule.pending && <p role="status">ממתין לסנכרון. עד לאישור, התזמונים הקודמים עשויים לפעול.</p>}
          {schedule.conflict && <p role="alert">מחשב אחר שינה את הלוח. מוצגת הגרסה המשותפת.</p>}
          {schedule.rules.map(r => (
            <div key={r.time}>
              <bdi>{r.time}</bdi>
              <span>
                {r.setting === 'humanTracking' ? 'מעקב אדם' : 'מעקב תנועה'} · {r.on ? 'הפעלה' : 'כיבוי'}
                <br />
                {r.days === 127 ? 'כל יום' : week.filter((_, i) => r.days & (1 << i)).join(' ')}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  actions.saveSchedule(
                    schedule.version,
                    schedule.rules.filter(old => old !== r),
                  )
                }
              >
                הסרה
              </button>
            </div>
          ))}
          {available.length > 0 && schedule.rules.length < 12 && (
            <>
              <div>
                <select
                  disabled={busy}
                  aria-label="סוג מעקב"
                  value={setting}
                  onChange={e => setSetting(e.target.value)}
                >
                  {available.map(f => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <select
                  disabled={busy}
                  aria-label="פעולה מתוזמנת"
                  value={String(on)}
                  onChange={e => setOn(e.target.value === 'true')}
                >
                  <option value="false">כיבוי</option>
                  <option value="true">הפעלה</option>
                </select>
                <input
                  aria-label="שעת שינוי המעקב"
                  type="time"
                  disabled={busy}
                  value={time}
                  onChange={e => setTime(e.target.value)}
                />
              </div>
              <div>
                {week.map((d, i) => (
                  <button
                    type="button"
                    disabled={busy}
                    key={d}
                    aria-pressed={!!(days & (1 << i))}
                    onClick={() => setDays(days ^ (1 << i))}
                  >
                    {d}
                  </button>
                ))}
              </div>
              {duplicate && <p>כבר קיים תזמון בשעה זו. בחרו שעה אחרת.</p>}
              <button
                type="button"
                disabled={busy || !time || !days || duplicate || !available.some(f => f.key === setting)}
                onClick={() =>
                  actions.saveSchedule(
                    schedule.version,
                    [...schedule.rules, { time, days, on, setting }].sort((a, b) => a.time.localeCompare(b.time)),
                  )
                }
              >
                הוספת תזמון
              </button>
            </>
          )}
        </>
      )}
    </details>
  );
}

function DeviceSettings({
  schedule,
  dialog,
  name,
  adjustable,
  fastVideos,
  status,
  busy,
  fields,
  observations,
  canEditWindow,
  storage,
  power,
  actions,
}: View & { dialog: RefObject<HTMLDialogElement | null>; actions: Actions }) {
  const speaker = fields.find(field => field.key === 'speakerVolume');
  const { storageTicket: ticket, storageActions = [], recordingModes = [] } = storage;
  const cardActions = storageActions.filter(action => action !== 'restart');
  const { surveillanceStart, surveillanceEnd } = observations;
  return (
    <dialog
      ref={dialog}
      className="camera-edit"
      id="camera-device-settings"
      aria-labelledby="camera-device-settings-title"
      onClose={actions.closed}
    >
      <h2 id="camera-device-settings-title">הגדרות מצלמה</h2>
      <p id="camera-device-settings-name" dir="auto">
        {name}
      </p>
      <p id="camera-device-settings-status" role="status">
        {status}
      </p>
      <div className="camera-settings-scroll">
        {ticket && storageActions.includes('restart') && (
          <CameraRestart
            key={ticket}
            name={name}
            disabled={busy}
            restart={() => actions.storage({ action: 'restart', confirmation: 'restart', ticket })}
          />
        )}
        {power && <PowerSwitch on={power.on} busy={busy} change={actions.switchPower} />}
        {adjustable && (
          <TrackingSchedule
            key={name + fields.map(f => f.key).join(',')}
            schedule={schedule}
            fields={fields}
            actions={actions}
            busy={busy}
          />
        )}
        {surveillanceStart && surveillanceEnd && (
          <SurveillanceHours
            key={JSON.stringify([name, surveillanceStart, surveillanceEnd])}
            window={{ start: surveillanceStart, end: surveillanceEnd }}
            writable={canEditWindow}
            disabled={busy}
            save={actions.surveillance}
          />
        )}
        <ObservationCards report={observations} modeControl={cardActions.includes('recordingMode')}>
          {ticket && cardActions.length > 0 && (
            <StorageControls
              key={ticket}
              name={name}
              disabled={busy}
              report={observations}
              actions={cardActions}
              modes={recordingModes}
              ticket={ticket}
              send={actions.storage}
            />
          )}
        </ObservationCards>
        {speaker && (
          <SpeakerVolume
            key={String(speaker.value)}
            field={speaker}
            busy={busy}
            change={value => actions.change(speaker, value)}
          />
        )}
        <div id="camera-device-settings-fields" className="camera-device-settings-fields">
          {observations.patrolWindow && (
            <section aria-label="סיור">
              <h3>
                <Icon name="camera" />
                סיור
              </h3>
              <div className="setting-switch">
                <strong>שעות סיור שמורות</strong>
                <bdi dir="ltr">{observations.patrolWindow}</bdi>
              </div>
            </section>
          )}
          {sections.map(({ heading, icon, matches }) => {
            const items = fields.filter(matches);
            if (!items.length) return null;
            return (
              <section key={heading} aria-label={heading}>
                <h3>
                  <Icon name={icon} />
                  {heading}
                </h3>
                {items.map(field => (
                  <SettingField
                    key={field.key}
                    field={field}
                    busy={busy}
                    change={value => actions.change(field, value)}
                  />
                ))}
              </section>
            );
          })}
          {fastVideos && (
            <section aria-label="סרטון מהיר">
              <h3>
                <Icon name="fast-forward" />
                סרטון מהיר
              </h3>
              <div className="setting-switch">
                <span>
                  <strong>שעות של הקלטה בסרטון קצר</strong>
                  <small>הכנה, תזמון קבוע, צפייה והורדה</small>
                </span>
                <button type="button" className="button" aria-haspopup="dialog" onClick={actions.fastVideos}>
                  פתיחה
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
      <form method="dialog" className="camera-edit-actions">
        <button
          type="button"
          className="button"
          id="camera-device-settings-refresh"
          hidden={!adjustable}
          disabled={busy}
          onClick={actions.refresh}
        >
          רענון
        </button>
        <button type="submit" className="button primary">
          סגירה
        </button>
      </form>
    </dialog>
  );
}

function SpeakerVolume({ field, busy, change }: { field: Field; busy: boolean; change: (value: number) => void }) {
  const [draft, setDraft] = useState(Number(field.value));
  return (
    <section className="camera-observation camera-volume" aria-label={field.label}>
      <h3>
        <Icon name="volume" />
        {field.label}
      </h3>
      <div className="camera-volume-controls">
        <input
          name={field.key}
          aria-label={field.label}
          aria-describedby="camera-speaker-volume-current"
          type="range"
          min={0}
          max={100}
          step={1}
          value={draft}
          disabled={busy || !field.writable}
          onChange={event => setDraft(Number(event.currentTarget.value))}
        />
        <output dir="ltr">{draft}%</output>
        {field.writable && (
          <button
            type="button"
            className="button primary"
            disabled={busy || draft === field.value}
            onClick={() => change(draft)}
          >
            שמירת עוצמה
          </button>
        )}
      </div>
      <small id="camera-speaker-volume-current">
        נשמר במצלמה <bdi>{field.value}%</bdi>
      </small>
    </section>
  );
}

function PowerSwitch({ on, busy, change }: { on: boolean | undefined; busy: boolean; change: (on: boolean) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const unknown = on === undefined;
  useLayoutEffect(() => {
    if (input.current) input.current.indeterminate = unknown;
  }, [unknown]);
  return (
    <label className="setting-switch" id="camera-device-settings-power-row">
      <span className="setting-switch-copy">
        <strong>מצלמה פעילה</strong>
        <small id="camera-device-settings-power-detail">
          {unknown ? 'מצב המצלמה לא אומת. נסו לרענן.' : 'כיבוי מפסיק את השידור מהמצלמה.'}
        </small>
      </span>
      <input
        ref={input}
        type="checkbox"
        role="switch"
        id="camera-device-settings-power"
        aria-label="מצלמה פעילה"
        aria-describedby="camera-device-settings-power-detail"
        checked={on === true}
        disabled={busy || unknown}
        onChange={event => change(event.currentTarget.checked)}
      />
    </label>
  );
}

function SettingField({ field, busy, change }: { field: Field; busy: boolean; change: (value: Value) => void }) {
  const { key, label, detail, value, options, writable } = field;
  const choice = typeof value === 'number';
  const control = {
    name: key,
    'aria-label': label,
    'aria-describedby': `camera-setting-${key}-detail`,
    disabled: busy || !writable,
  };
  return (
    <label className={choice ? 'setting-switch setting-select' : 'setting-switch'} data-readonly={!writable}>
      <span className="setting-switch-copy">
        <strong>{label}</strong>
        <small id={control['aria-describedby']}>{detail}</small>
      </span>
      {choice ? (
        <select {...control} value={value} onChange={event => change(Number(event.currentTarget.value))}>
          {options.map(option => (
            <option key={option.value} value={option.value}>
              {choiceLabel(option)}
            </option>
          ))}
        </select>
      ) : (
        <input
          {...control}
          type="checkbox"
          role="switch"
          checked={value}
          onChange={event => change(event.currentTarget.checked)}
        />
      )}
    </label>
  );
}
