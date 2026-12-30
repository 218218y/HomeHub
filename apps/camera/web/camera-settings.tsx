import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import {
  readShortcuts,
  setShortcut,
  shortcutLimit,
  subscribeShortcutChanges,
  validShortcutId,
} from '../../../shared/ui/home-shortcuts.js';
import { decodeCameraPreferences } from '../public/layout-preference.js';

type Preferences = ReturnType<typeof decodeCameraPreferences>;
type Quality = 'auto' | 'high' | 'low';
type TalkProbe = 'off' | '20' | '40';
type Shortcut = { id: string; name: string };
export type Settings = Pick<
  Preferences,
  'columns' | 'engine' | 'dualView' | 'policy' | 'audioByDefault' | 'volume' | 'resumeSelection' | 'layouts'
> & {
  quality: Quality;
  qualityMessage: string;
  canControl: boolean;
  /** Whether this page may keep shortcuts for the home page, and the cameras to choose from. */
  shortcutsAvailable: boolean;
  shortcuts: Shortcut[];
  editing: boolean;
  reorderDisabled: boolean;
  recordAudio: boolean;
  recordAudioAvailable: boolean;
  talkProbe: TalkProbe;
  talkProbeAvailable: boolean;
  serviceStatus: string;
  serviceBusy: boolean;
  serviceReport: boolean;
  playbackBusy: boolean;
};
export type SettingsActions = {
  columns: (value: Preferences['columns']) => void;
  engine: (value: Preferences['engine']) => void;
  quality: (value: Quality) => void;
  dualView: (value: boolean) => void;
  policy: (value: Preferences['policy']) => void;
  audio: (value: boolean) => void;
  volume: (value: number) => void;
  saveVolume: () => void;
  resume: (value: boolean) => void;
  resetLayout: () => void;
  reorder: () => void;
  loadLayout: (name: string) => void;
  saveLayout: (name: string) => string | undefined;
  deleteLayout: (name: string) => void;
  checkService: () => void;
  playbackReport: () => void;
  openAccount: () => void;
  talkProbe: (value: TalkProbe) => void;
  saveTalkProbe: () => void;
  recordAudio: (value: boolean) => void;
};
export const initialSettings: Settings = {
  ...decodeCameraPreferences(null),
  quality: 'auto',
  qualityMessage: '',
  canControl: false,
  shortcutsAvailable: false,
  shortcuts: [],
  editing: false,
  reorderDisabled: true,
  recordAudio: true,
  recordAudioAvailable: false,
  talkProbe: 'off',
  talkProbeAvailable: false,
  serviceStatus: '',
  serviceBusy: false,
  serviceReport: false,
  playbackBusy: false,
};

export function CameraColumns({
  value,
  change,
}: {
  value: Preferences['columns'];
  change: SettingsActions['columns'] | undefined;
}) {
  return (
    <label className="layout-select icon-button toolbar-icon" title="מספר מצלמות בשורה">
      <Icon name="grid" />
      <select
        id="columns"
        aria-label="מצלמות בשורה"
        value={value}
        onChange={event => change?.(event.currentTarget.value as Preferences['columns'])}
        disabled={!change}
      >
        <option value="auto">אוטומטי</option>
        <option value="1">עמודה אחת</option>
        <option value="2">2 עמודות</option>
        <option value="3">3 עמודות</option>
        <option value="4">4 עמודות</option>
      </select>
    </label>
  );
}

function SettingSwitch({
  inputId,
  title,
  detail,
  checked,
  change,
  id,
  hidden,
}: {
  inputId: string;
  title: string;
  detail: string;
  checked: boolean;
  change?: ((value: boolean) => void) | undefined;
  id?: string;
  hidden?: boolean;
}) {
  return (
    <label className="setting-switch" id={id} hidden={hidden}>
      <span className="setting-switch-copy">
        <strong>{title}</strong>
        <small id={inputId + '-detail'}>{detail}</small>
      </span>
      <input
        id={inputId}
        type="checkbox"
        role="switch"
        aria-label={title}
        aria-describedby={inputId + '-detail'}
        checked={checked}
        onChange={event => change?.(event.currentTarget.checked)}
      />
    </label>
  );
}

function ShortcutSettings({ devices, enabled }: { devices: Shortcut[]; enabled: boolean }) {
  const [selected, setSelected] = useState(() => (enabled ? readShortcuts() : []));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => setSelected(readShortcuts());
    const unsubscribe = subscribeShortcutChanges(refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  }, [enabled]);
  return (
    <details id="home-shortcut-settings" className="shortcut-settings" hidden={!enabled}>
      <summary>
        <span className="shortcut-setting-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <rect x="3" y="3" width="7" height="7" rx="2" />
            <rect x="14" y="3" width="7" height="7" rx="2" />
            <rect x="3" y="14" width="7" height="7" rx="2" />
            <path d="M17.5 14v7M14 17.5h7" />
          </svg>
        </span>
        <span className="shortcut-setting-copy">
          <strong>קיצורים במסך הבית</strong>
          <small>גישה מהירה למצלמות שבחרתם</small>
        </span>
        <span id="home-shortcut-count" className="shortcut-setting-count">
          {selected.length}/{shortcutLimit}
        </span>
      </summary>
      <small>בחרו מצלמות לצפייה מהירה (עד {shortcutLimit}). הבחירה נשמרת במכשיר הזה בלבד.</small>
      <div id="home-shortcut-choices" className="shortcut-choices">
        {enabled &&
          devices
            .filter(item => validShortcutId(item.id))
            .map(item => (
              <label className="shortcut-choice" key={item.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(item.id)}
                  onChange={event => {
                    setFailed(!setShortcut(location.port, item.id, event.currentTarget.checked));
                    setSelected(readShortcuts());
                  }}
                />
                <bdi>{item.name}</bdi>
                <span className="shortcut-choice-mark" aria-hidden="true" />
              </label>
            ))}
      </div>
      <p id="home-shortcut-error" role="alert" hidden={!failed}>
        לא ניתן לשמור את הקיצור.
      </p>
    </details>
  );
}

const qualityChoices = [
  ['auto', 'Auto', 'אוטומטית'],
  ['high', 'High', 'גבוהה'],
  ['low', 'Low', 'חסכונית'],
] as const;

function DefaultQuality({ state, choose }: { state: Settings; choose: SettingsActions['quality'] | undefined }) {
  return (
    <section className="quality-setting" aria-labelledby="default-live-quality-heading" hidden={!state.canControl}>
      <div className="quality-setting-heading">
        <span className="quality-setting-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="13" rx="3" />
            <path d="M8 21h8M9 17v4m6-4v4M7 12l3-3 3 3 4-4" />
          </svg>
        </span>
        <div>
          <strong id="default-live-quality-heading">איכות וידאו לכל המצלמות</strong>
          <small>ברירת מחדל לצפייה חיה</small>
        </div>
      </div>
      <div
        id="default-live-quality"
        className="quality-segments"
        role="group"
        aria-labelledby="default-live-quality-heading"
        aria-describedby="default-live-quality-note"
      >
        {qualityChoices.map(([value, code, name]) => (
          <button
            key={value}
            type="button"
            value={value}
            aria-pressed={state.quality === value}
            onClick={() => choose?.(value)}
          >
            <span dir="ltr">{code}</span>
            <small>{name}</small>
          </button>
        ))}
      </div>
      <small id="default-live-quality-note">
        לחיצה מחילה את הבחירה על כל המצלמות, גם אם נבחרה להן איכות אחרת. במצלמות Xiaomi שתומכות בשינוי תוך כדי צפייה,
        הבחירה נשלחת בלי לנתק את השידור.
      </small>
      <output id="default-live-quality-status" role="status">
        {state.qualityMessage}
      </output>
    </section>
  );
}

function positionSettings(anchor: HTMLElement, panel: HTMLElement) {
  const bounds = anchor.getBoundingClientRect();
  const gutter = 12;
  const width = Math.min(320, innerWidth - gutter * 2);
  const top = Math.min(bounds.bottom + 8, Math.max(gutter, innerHeight - 140));
  panel.style.left = Math.max(gutter, Math.min(bounds.left, innerWidth - width - gutter)) + 'px';
  panel.style.top = top + 'px';
  panel.style.width = width + 'px';
  panel.style.maxHeight = Math.max(0, innerHeight - top - gutter) + 'px';
  panel.dataset.positioned = '';
}

export function closeSettings(details: HTMLDetailsElement | null | undefined, returnFocus = false) {
  if (!details?.open) return;
  details.open = false;
  if (returnFocus) details.querySelector('summary')?.focus({ preventScroll: true });
}

export function CameraSettings({
  state,
  actions,
  dialog,
}: {
  state: Settings;
  actions: SettingsActions | undefined;
  dialog: RefObject<HTMLDetailsElement | null> | undefined;
}) {
  const summary = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const volume = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const details = dialog?.current,
      anchor = summary.current,
      options = panel.current;
    if (!details || !anchor || !options) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const position = () => {
      if (details.open) positionSettings(anchor, options);
      else delete options.dataset.positioned;
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !details.contains(event.target)) closeSettings(details);
    };
    window.addEventListener('resize', position, { signal });
    window.addEventListener('scroll', position, { passive: true, signal });
    document.addEventListener('pointerdown', outside, { signal });
    document.addEventListener('focusin', outside, { signal });
    document.addEventListener(
      'keydown',
      event => {
        if (event.key !== 'Escape' || !details.open || event.defaultPrevented) return;
        event.preventDefault();
        closeSettings(details, true);
      },
      { signal },
    );
    return () => lifetime.abort();
  }, [dialog]);
  useLayoutEffect(() => {
    const field = volume.current,
      save = actions?.saveVolume;
    if (!field || !save) return;
    field.addEventListener('change', save);
    return () => field.removeEventListener('change', save);
  }, [actions]);

  return (
    <details
      className="view-settings"
      ref={dialog}
      onToggle={event => {
        if (event.target !== event.currentTarget || !panel.current || !summary.current) return;
        if (event.currentTarget.open) positionSettings(summary.current, panel.current);
        else delete panel.current.dataset.positioned;
      }}
    >
      <summary
        ref={summary}
        className="icon-button toolbar-icon"
        aria-label="הגדרות תצוגה"
        title="הגדרות תצוגה"
        onClick={event => {
          if (!actions) {
            event.preventDefault();
            return;
          }
          if (!dialog?.current?.open && panel.current) positionSettings(event.currentTarget, panel.current);
        }}
      >
        <Icon name="settings" />
      </summary>
      <div className="view-options" ref={panel}>
        <ShortcutSettings devices={state.shortcuts} enabled={state.shortcutsAvailable} />
        <ViewingSettings state={state} actions={actions} volume={volume} />
        <LayoutSettings state={state} actions={actions} />
        <ServiceSettings state={state} actions={actions} dialog={dialog} />
        <StreamSettings state={state} actions={actions} />
      </div>
    </details>
  );
}

function ViewingSettings({
  state,
  actions,
  volume,
}: {
  state: Settings;
  actions: SettingsActions | undefined;
  volume: RefObject<HTMLInputElement | null>;
}) {
  return (
    <>
      <DefaultQuality state={state} choose={actions?.quality} />
      <SettingSwitch
        inputId="audio-by-default"
        title="שמע פעיל כברירת מחדל"
        detail="בכל מצלמה בצפייה חיה ובהקלטות, במכשיר הזה בלבד"
        checked={state.audioByDefault}
        change={actions?.audio}
      />
      <label htmlFor="live-volume">עוצמת שמע חי</label>
      <input
        ref={volume}
        id="live-volume"
        type="range"
        min="0"
        max="100"
        value={state.volume}
        onInput={event => actions?.volume(event.currentTarget.valueAsNumber)}
      />
      <SettingSwitch
        inputId="resume-selection"
        title="הפעל את המצלמות שבחרתי בפתיחה הבאה"
        detail="בפתיחה הבאה ייפתחו לבד אותן מצלמות שצפיתם בהן"
        checked={state.resumeSelection}
        change={actions?.resume}
      />
    </>
  );
}

/** How the pictures arrive. Set once and seldom changed, so it closes the menu. */
function StreamSettings({ state, actions }: { state: Settings; actions: SettingsActions | undefined }) {
  return (
    <>
      <label htmlFor="live-engine">מנוע צפייה חיה</label>
      <select
        id="live-engine"
        value={state.engine}
        onChange={event => actions?.engine(event.currentTarget.value as Preferences['engine'])}
      >
        <option value="go2rtc">go2rtc – צפייה מהירה</option>
        <option value="xiaomi">Xiaomi – צפייה ושליטה</option>
      </select>
      <small>הדרך שבה התמונה מגיעה מהמצלמה. go2rtc נפתח מהר יותר, ו־Xiaomi מאפשר גם את פעולות המצלמה.</small>
      <SettingSwitch
        inputId="live-dual-view"
        title="צפייה בשתי עדשות C500os דרך Xiaomi"
        detail="מצלמה עם שתי עדשות מציגה את שתיהן יחד. פועל רק במנוע Xiaomi."
        checked={state.dualView}
        change={actions?.dualView}
      />
      <label htmlFor="stream-policy">שידורים ברקע</label>
      <select
        id="stream-policy"
        value={state.policy}
        onChange={event => actions?.policy(event.currentTarget.value as Preferences['policy'])}
      >
        <option value="keep">שמירה על שידורים פתוחים</option>
        <option value="balanced">שמירה בהגדלה, חיסכון בהקלטות</option>
        <option value="economy">חיסכון במיקוד ואחרי דקה ברקע</option>
      </select>
      <small>
        מה קורה לשידורים כשמגדילים מצלמה, צופים בהקלטה או משאירים את הדף ברקע. שמירה חוזרת מהר, וחיסכון מפחית עומס.
      </small>
    </>
  );
}

function LayoutSettings({ state, actions }: { state: Settings; actions: SettingsActions | undefined }) {
  const name = useRef<HTMLInputElement>(null);
  const [layout, setLayout] = useState('');
  function saveLayout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = name.current;
    if (!field || !actions) return;
    const error = actions.saveLayout(field.value.trim());
    if (error) {
      field.setCustomValidity(error);
      field.reportValidity();
    } else {
      event.currentTarget.reset();
      setLayout('');
    }
  }

  return (
    <>
      <button
        type="button"
        className="button"
        id="reorder"
        aria-pressed={state.editing}
        disabled={state.reorderDisabled}
        onClick={actions?.reorder}
      >
        {state.editing ? 'סיום עריכת מצלמות' : state.canControl ? 'עריכת שמות וסדר מצלמות' : 'עריכת סדר מצלמות'}
      </button>
      <button type="button" className="button" id="reset-layout" onClick={actions?.resetLayout}>
        איפוס פריסה
      </button>
      <label htmlFor="saved-layouts">פריסות שמורות</label>
      <select
        id="saved-layouts"
        value={layout}
        onChange={event => {
          setLayout(event.currentTarget.value);
          actions?.loadLayout(event.currentTarget.value);
        }}
      >
        <option value="">בחרו פריסה</option>
        {state.layouts.map(item => (
          <option key={item.name} value={item.name}>
            {item.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="button"
        id="delete-layout"
        disabled={!layout}
        onClick={() => {
          actions?.deleteLayout(layout);
          name.current?.setCustomValidity('');
          setLayout('');
        }}
      >
        מחק פריסה שמורה
      </button>
      <form id="save-layout" className="save-layout" onSubmit={saveLayout}>
        <input
          ref={name}
          type="text"
          maxLength={32}
          id="layout-name"
          aria-label="שם לפריסה"
          placeholder="שם לפריסה חדשה"
          required
          onInput={event => event.currentTarget.setCustomValidity('')}
        />
        <button type="submit" className="button">
          שמור
        </button>
      </form>
    </>
  );
}

function ServiceSettings({
  state,
  actions,
  dialog,
}: {
  state: Settings;
  actions: SettingsActions | undefined;
  dialog: RefObject<HTMLDetailsElement | null> | undefined;
}) {
  return (
    <>
      <button
        type="button"
        className="button"
        id="check-service"
        disabled={state.serviceBusy}
        onClick={actions?.checkService}
      >
        בדיקת שירותים
      </button>
      <button
        type="button"
        className="button"
        id="xiaomi-account-open"
        aria-haspopup="dialog"
        hidden={!state.canControl}
        onClick={() => {
          closeSettings(dialog?.current, true);
          actions?.openAccount();
        }}
      >
        חשבון Xiaomi
      </button>
      <output id="service-status" role="status" hidden={!state.serviceStatus}>
        {state.serviceStatus}
      </output>
      <a
        className="button"
        id="save-service-report"
        href="../health"
        download="camera-hub-health.json"
        hidden={!state.serviceReport}
      >
        הורדת דוח אבחון
      </a>
      <button
        type="button"
        className="button"
        id="save-playback-report"
        disabled={state.playbackBusy}
        onClick={actions?.playbackReport}
      >
        הורדת מדדי צפייה חיה
      </button>
      <label htmlFor="talk-probe-mode">מעבדת שמע – לשיחה הבאה בלבד</label>
      <select
        id="talk-probe-mode"
        value={state.talkProbe}
        aria-describedby="talk-probe-note"
        onChange={event => actions?.talkProbe(event.currentTarget.value as TalkProbe)}
      >
        <option value="off">כבוי (רגיל)</option>
        <option value="20">בדיקת שמע גולמי – 20ms</option>
        <option value="40">ניסוי השוואה – 40ms</option>
      </select>
      <small id="talk-probe-note">
        לצורך בדיקה בהסכמת המשתתפים בלבד: עד 10 שניות קול משני הכיוונים בזיכרון. סיימו את השיחה והורידו בתוך שתי דקות,
        או שהדגימה תימחק. לא נכלל בדוח הצפייה הרגיל.
      </small>
      <button
        type="button"
        className="button"
        id="save-talk-probe"
        disabled={!state.talkProbeAvailable}
        onClick={actions?.saveTalkProbe}
      >
        הורדת דגימת מעבדת שמע
      </button>
      <SettingSwitch
        inputId="record-source-audio"
        title="כלול את שמע המצלמה בהקלטת וידאו"
        detail="משפיע על הקובץ הנשמר, לא על השמע בצפייה"
        checked={state.recordAudio}
        change={actions?.recordAudio}
        id="record-source-audio-setting"
        hidden={!state.recordAudioAvailable}
      />
    </>
  );
}
