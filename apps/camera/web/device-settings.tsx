import { Hint } from '../../../shared/ui/react/Hint.tsx';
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
import { BoundsEditor, type BoundsChange } from './BoundsEditor.tsx';
import { SurveillanceHours, type WindowChange } from './surveillance-window.tsx';
import { ObservationCards } from './camera-observations.tsx';
import { CameraRestart } from './camera-restart.tsx';
import { mountView } from './mounted-view.tsx';
import { choiceLabel, settingLabels, type Option } from './setting-labels.ts';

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
export type DeviceReply = {
  /** What the home calls this camera in its schedules and rules. */
  sharedKey?: string;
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
  liveVideo: (camera: Camera) => HTMLVideoElement | undefined;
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
    change?: Change | StorageChange | WindowChange | BoundsChange,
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
  name: string;
  sharedKey: string;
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
  liveVideo: () => HTMLVideoElement | undefined;
  closed: () => void;
  refresh: () => void;
  change: (field: Field, value: Value) => void;
  storage: (change: StorageChange) => void;
  bounds: (change: BoundsChange) => Promise<boolean>;
  surveillance: (change: WindowChange) => Promise<boolean>;
  switchPower: (on: boolean) => void;
  fastVideos: () => void;
};

/** The settings of this camera that can be shown. A choice without the list it was made from cannot. */
function readFields(reply: DeviceReply | undefined) {
  return Object.entries(settingLabels).flatMap(([key, [label, detail]]): Field[] => {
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
    liveVideo: () => (valid(current) ? host.liveVideo(current.camera) : undefined),
    closed() {
      current?.lifetime.abort();
      current = undefined;
      view.update(blank);
    },
    refresh: () => void load(current),
    change: (field, value) => void change(field, value),
    storage: request => void updateStorage(request),
    surveillance: updateSurveillance,
    async bounds(change) {
      const session = current;
      if (!valid(session) || session.busy) return false;
      hold(session, { status: 'שומר ומאמת את הגבולות במצלמה…' });
      let verified: boolean;
      try {
        const reply = await host.settings(session.camera, session.lifetime.signal, change);
        const actual = reply?.observations?.[change.setting];
        verified = !!actual && Object.entries(change.value).every(([k, v]) => actual[k as keyof typeof actual] === v);
      } catch {
        verified = false;
      }
      if (!valid(session)) return false;
      session.busy = false;
      await load(session);
      if (!valid(session)) return false;
      view.update({
        status: verified
          ? 'הגבולות נשמרו ואומתו במצלמה.'
          : 'השמירה לא אומתה. בדקו שהאזור כבוי והשוו את הגבולות שנקראו מחדש לפני שינוי נוסף.',
      });
      return verified;
    },
    switchPower: on => void switchPower(on),
    fastVideos: () => valid(current) && host.openFastVideos(current.camera),
  };
  const blank: Omit<View, 'adjustable' | 'fastVideos'> = {
    name: '',
    sharedKey: '',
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
      sharedKey: /^[a-f0-9]{24}$/.test(reply?.sharedKey ?? '') ? reply!.sharedKey! : '',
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
      if (value === true && (setting === 'virtualFence' || setting === 'zoneActive'))
        problem += ' בדקו ב־Xiaomi Home שהגבול שמור במצלמה.';
      if (setting === 'cruiseMode' && value === 1) problem += ' בדקו שהסיור כבוי ושיש תחנות שמורות ב־Xiaomi Home.';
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
    const patrol = change.setting === 'patrolWindow';
    const warning = change.setting === 'warningWindow';
    hold(session, {
      status: warning ? 'שומר את שעות האזהרה…' : patrol ? 'שומר את שעות הסיור…' : 'שומר את שעות הניטור במצלמה…',
    });
    let verified = false;
    let status = '';
    try {
      const reply = await host.settings(session.camera, session.lifetime.signal, change);
      const [start, end] =
        change.setting !== 'surveillanceWindow'
          ? (reply?.observations?.[change.setting]?.split('–') ?? [])
          : [reply?.observations?.surveillanceStart, reply?.observations?.surveillanceEnd];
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
        ? warning
          ? 'שעות האזהרה נשמרו ואומתו במצלמה.'
          : patrol
            ? 'שעות הסיור נשמרו ואומתו במצלמה.'
            : 'שעות הניטור נשמרו ואומתו במצלמה.'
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
  'crySensitivity',
  'detectSound',
  'aiFrame',
]);
const patrol = new Set([
  'cruiseActive',
  'cruiseMode',
  'cruiseMinutes',
  'warningActive',
  'warningLight',
  'warningAudio',
  'warningPattern',
  'zoneActive',
  'zoneOutline',
  'petTracking',
  'virtualFence',
  'fenceEntry',
  'fenceExit',
  'fenceOutline',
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

function DeviceSettings({
  dialog,
  name,
  sharedKey,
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
        {sharedKey && (
          // The home keeps the hours and the rules of all its devices in one place, so they are written there.
          <a className="setting-switch" href={'/#schedules?camera=' + sharedKey}>
            <span className="setting-switch-copy">
              <strong>תזמונים וכללים</strong>
              <small>הדלקה, כיבוי ושינוי הגדרות בשעה קבועה או לפי מכשיר אחר בבית</small>
            </span>
            <Icon name="calendar" />
          </a>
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
          {(['zoneBounds', 'fenceBounds'] as const).map(setting => {
            const value = observations[setting];
            return (
              value && (
                <BoundsEditor
                  key={name + setting + JSON.stringify(value)}
                  setting={setting}
                  original={value}
                  save={actions.bounds}
                  liveVideo={actions.liveVideo}
                  busy={busy}
                />
              )
            );
          })}
          {observations.patrolWindow && (
            <SurveillanceHours
              setting="patrolWindow"
              key={name + observations.patrolWindow}
              window={{
                start: observations.patrolWindow.split('–')[0]!,
                end: observations.patrolWindow.split('–')[1]!,
              }}
              writable={fields.some(f => f.key === 'cruiseActive' && f.value === false)}
              disabled={busy}
              save={actions.surveillance}
            />
          )}
          {observations.warningWindow && (
            <SurveillanceHours
              setting="warningWindow"
              key={name + observations.warningWindow}
              window={{
                start: observations.warningWindow.split('–')[0]!,
                end: observations.warningWindow.split('–')[1]!,
              }}
              writable={fields.some(f => f.key === 'warningActive' && f.value === false)}
              disabled={busy}
              save={actions.surveillance}
            />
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

const extraHelp: Record<string, string> = {
  surveillance: 'שעות הניטור קובעות מתי המצלמה מחפשת אירועים. את ההקלטה הרציפה לכרטיס מגדירים בנפרד באחסון.',
  humanTracking: 'כדי לקבל התראה בלי להזיז את העדשה, הפעילו זיהוי אנשים והשאירו את המעקב כבוי.',
  motionTracking:
    'גם תנועה של ענפים או מכוניות עלולה להסיט את המצלמה מהכניסה. למעקב ממוקד יותר אפשר לבחור מעקב אחרי אנשים בדגמים תומכים.',
  detectionSensitivity: 'אם צללים ותנועות קטנות יוצרים התראות מיותרות, נסו להוריד דרגה ובדקו שוב באותה תאורה.',
  alarmInterval: 'לדוגמה, במרווח של עשר דקות ייתכן שכמה תנועות רצופות יגרמו להתראה אחת בלבד.',
  cruiseActive: 'במהלך סיור זווית הצילום משתנה. למעקב קבוע אחרי דלת או שער, כבו את הסיור וכוונו את העדשה לשם.',
  cruiseMode: 'בסיור בין תחנות המצלמה עוברת בין זוויות ששמרתם. אפשר לשמור זוויות נוספות בנגן.',
  zoneActive: 'סמנו רק את השטח שמעניין אתכם, למשל שביל הכניסה בלי הרחוב. לעריכת המסגרת כבו תחילה את האזור.',
  crySensitivity: 'אם מתקבלות התראות על רעשי רקע, נסו רגישות נמוכה יותר. הרגישות לתנועה נשארת ללא שינוי.',
  fenceOutline: 'הקו מסייע לראות את גבול הגדר. כדי לשנות את צורתה השתמשו בעורך הגבולות.',
  fenceEntry: 'ניתן לבחור כניסה, יציאה או את שני הכיוונים. הבחירה נשמרת גם כשהגדר כבויה.',
  fenceExit: 'כדי לזהות רק יציאה, הפעילו אפשרות זו וכבו את זיהוי הכניסה.',
  virtualFence: 'הגדר מיועדת לזיהוי חציית הגבול. כדי לשנות את מיקומו כבו את הגדר ופתחו את עורך הגבולות.',
  zoneOutline: 'הצגת קו המתאר עוזרת לבדוק את מיקום האזור. אזור הזיהוי עצמו מופעל במתג נפרד.',
  aiFrame: 'המסגרת עוקבת בתמונה אחרי מה שזוהה. כדי לקבוע היכן לחפש תנועה השתמשו באזור הזיהוי.',
  warningActive: 'בדקו את בחירת האור והצליל לפני ההפעלה. האזהרה מתרחשת במצלמה עצמה.',
  nightShot: 'כאשר מצלמים דרך חלון, תאורת הלילה עלולה להשתקף בזכוכית. אם יש תאורה בחוץ נסו לכבות אותה במצלמה.',
  speakerMute: 'השינוי משפיע על הקול הנשמע ליד המצלמה. לשינוי השמע במחשב השתמשו בסמל הרמקול בנגן.',
};
function SettingField({ field, busy, change }: { field: Field; busy: boolean; change: (value: Value) => void }) {
  const { key, label, detail, value, options, writable } = field;
  const choice = typeof value === 'number';
  return (
    <Hint text={extraHelp[key] ?? detail}>
      {described => {
        const control = {
          name: key,
          'aria-label': label,
          'aria-describedby': [`camera-setting-${key}-detail`, extraHelp[key] ? described['aria-describedby'] : '']
            .join(' ')
            .trim(),
          disabled: busy || !writable,
        };
        return (
          <label className={choice ? 'setting-switch setting-select' : 'setting-switch'} data-readonly={!writable}>
            <span className="setting-switch-copy">
              <strong>{label}</strong>
              <small id={`camera-setting-${key}-detail`}>{detail}</small>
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
      }}
    </Hint>
  );
}
