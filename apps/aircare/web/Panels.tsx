import type { ReactNode } from 'react';
import { bool, num } from '../../../shared/ui/react/device-client.ts';
import { freshnessLabel } from '../../../shared/ui/react/device-ui.tsx';
import type { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import type { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { availability, modeNames, mount, type Device } from './contracts.ts';
import { ModeIcon, RangeControl, Segments, Toggle, coverage } from './controls.tsx';

type Feed = ReturnType<typeof usePolling<{ devices: Device[] }>>;
type Values = Device['values'];
/** One purifier as it is shown: its last reading, whether that reading is live, and what may be changed now. */
export type Panel = {
  device: Device;
  stream: Feed;
  online: boolean;
  disabled: (field: string) => boolean;
  command: (field: string, value: number | boolean) => void;
};

const qualityLabels = {
  unknown: 'ממתין למדידה',
  stale: 'מדידה אחרונה',
  good: 'איכות אוויר טובה',
  moderate: 'איכות אוויר בינונית',
  poor: 'איכות אוויר ירודה',
};

// Xiaomi Smart Air Purifier 4 separates yellow and orange within the
// middle range. Use one amber phase for both on HomeHub's three-step display.
function airQuality({ pm25 }: Values, online: boolean): keyof typeof qualityLabels {
  if (!num(pm25) || pm25 < 0) return 'unknown';
  if (!online) return 'stale';
  return pm25 <= 20 ? 'good' : pm25 <= 55 ? 'moderate' : 'poor';
}

/** Why the purifier cannot be controlled now, or nothing. */
function connectionHint(device: Device, stream: Feed) {
  if (stream.freshness === 'refreshing') return 'מתבצעת קריאה עדכנית; השליטה תהיה זמינה לאחר אימות מצב המטהר.';
  if (stream.freshness !== 'current')
    return 'לא התקבלה תשובה עדכנית משירות AirCare. נסו לרענן את המצב; אם הבעיה נמשכת בדקו את השער ואת השירות המקומי.';
  return {
    offline:
      'שירות AirCare לא קיבל תשובה מאומתת מהמטהר ברשת הביתית. בדקו שהוא פועל, את כתובת ה־IP ואת החיבור בממשק המקומי.',
    needsAuthorization:
      'שירות AirCare לא הצליח לקרוא את הרשאת המטהר. יש לבדוק את החיבור השמור בממשק המקומי של Windows.',
    identityMismatch: 'המכשיר בכתובת השמורה אינו המטהר הרשום. יש לעדכן את החיבור בממשק המקומי.',
    waiting: 'שירות AirCare ממתין לקריאה ראשונה מהמטהר.',
    pendingVerification: 'החיבור למטהר ממתין לאימות בממשק המקומי.',
    stale: 'שירות AirCare דיווח שהמדידה האחרונה אינה עדכנית. נסו לרענן את המצב.',
    unverified: 'הפעולה האחרונה לא אומתה על ידי המטהר. רעננו את מצב המטהר לפני פקודה נוספת.',
    online: '',
  }[device.availability];
}

function measure(values: Values, key: string, unit: string, digits?: number) {
  const value = values[key];
  return num(value) ? `${digits === undefined ? value : value.toFixed(digits)}${unit}` : '—';
}

/** The mode that the purifier reported, or the last one that is known. */
const modeOf = ({ values, lastMode }: Device) => (num(values.mode) ? values.mode : lastMode);

function AirGauge({ values: { pm25 }, quality }: { values: Values; quality: keyof typeof qualityLabels }) {
  return (
    <div className="gauge">
      <svg viewBox="0 0 260 168" aria-hidden="true">
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          data-band="good"
        />
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          strokeDashoffset="-35.5"
          data-band="moderate"
        />
        <path
          className="gauge-segment"
          d="M32 146a104 104 0 1 1 196 0"
          pathLength="100"
          strokeDasharray="29 71"
          strokeDashoffset="-71"
          data-band="poor"
        />
      </svg>
      <div className="gauge-value">
        <strong dir="ltr">{num(pm25) && pm25 >= 0 ? pm25 : '—'}</strong>
        <span dir="ltr">PM2.5 · µg/m³</span>
      </div>
      <div className="air-quality-label">
        <span aria-hidden="true" />
        {qualityLabels[quality]}
      </div>
    </div>
  );
}

function PowerButton({ panel: { device, disabled, command } }: { panel: Panel }) {
  const { values } = device;
  if (!bool(values.power)) return null;
  return (
    <button
      className="power-button"
      type="button"
      aria-label={values.power ? 'כיבוי' : 'הפעלה'}
      aria-pressed={values.power}
      disabled={disabled('power')}
      onClick={() => command('power', !values.power)}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M12 3v9M6 6a8 8 0 1 0 12 0" />
      </svg>
    </button>
  );
}

function ModeButtons({ panel: { device, disabled, command } }: { panel: Panel }) {
  const mode = modeOf(device);
  if (!num(mode)) return null;
  return (
    <div className="modes" role="group" aria-label="מצב פעולה">
      {modeNames.map((name, index) => (
        <button
          key={name}
          type="button"
          aria-pressed={mode === index}
          disabled={disabled('mode')}
          onClick={() => command('mode', index)}
        >
          <span className="mode-icon">
            <ModeIcon mode={index} />
          </span>
          {name}
        </button>
      ))}
    </div>
  );
}

/** The card of the purifier on the home page. */
export function AirShortcut({ panel, children }: { panel: Panel; children: ReactNode }) {
  const { device, stream, online } = panel;
  const { values } = device;
  const quality = airQuality(values, online);
  return (
    <section className="panel air aircare-shortcut" data-air-quality={quality} aria-label={device.name}>
      <div className="section-head">
        <div>
          <h2 dir="auto">{device.name}</h2>
          <span className="muted">
            {online
              ? values.power === true
                ? 'פועל'
                : values.power === false
                  ? 'כבוי'
                  : 'מחובר'
              : stream.freshness === 'refreshing'
                ? freshnessLabel(stream)
                : 'לא זמין / מידע ישן'}
          </span>
        </div>
        <PowerButton panel={panel} />
      </div>
      <AirGauge values={values} quality={quality} />
      <div className="metrics">
        <div>
          <b dir="ltr">{measure(values, 'temperature', '°C', 1)}</b>
          <span>טמפרטורה</span>
        </div>
        <div>
          <b dir="ltr">{measure(values, 'humidity', '%')}</b>
          <span>לחות</span>
        </div>
        <div>
          <b dir="ltr">{num(values.filterRemaining) ? `${values.filterRemaining}%` : '—'}</b>
          <span>מסנן</span>
        </div>
      </div>
      <ModeButtons panel={panel} />
      {children}
    </section>
  );
}

export function AirPanel({
  panel,
  control,
  role,
}: {
  panel: Panel;
  control: boolean;
  role: ReturnType<typeof usePageRole>;
}) {
  const { device, stream, online } = panel;
  const { values } = device;
  const quality = airQuality(values, online);
  const hint = connectionHint(device, stream);
  return (
    <section className="panel air" data-air-quality={quality}>
      <div className="section-head">
        <div>
          <h2>{device.name}</h2>
          <span className="muted">{device.room || 'Xiaomi Smart Air Purifier 4'}</span>
        </div>
        <span className={'badge' + (online ? ' online' : '')}>
          {stream.freshness === 'current' ? availability[device.availability] : freshnessLabel(stream)}
        </span>
      </div>
      <AirGauge values={values} quality={quality} />
      {hint && (
        <p className="mode-note" role="status">
          {hint}
        </p>
      )}
      {mount && !control && (
        <p className="mode-note" role="status">
          {role === 'view'
            ? 'החשבון מחובר בהרשאת צפייה בלבד; השליטה ורענון יזום אינם זמינים.'
            : 'לא התקבלה הרשאת שליטה מהשער. בדקו שהפלטפורמה ו־AirCare מעודכנים וחזרו לדף הבית.'}
        </p>
      )}
      <p className="freshness">
        {device.checkedAt !== null
          ? `${online ? 'נמדד' : 'מדידה אחרונה'} ב־${new Date(device.checkedAt * 1000).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
          : 'אין עדיין מדידה'}{' '}
        · {online ? 'עדכון אוטומטי' : 'הנתונים אינם חיים'}
      </p>
      <div className="metrics">
        <div>
          <b dir="ltr">{measure(values, 'temperature', '°C', 1)}</b>
          <span>טמפרטורה</span>
        </div>
        <div>
          <b dir="ltr">{measure(values, 'humidity', '%')}</b>
          <span>לחות</span>
        </div>
        <div>
          <b dir="ltr">{measure(values, 'motorRpm', '')}</b>
          <span>סל״ד</span>
        </div>
      </div>
    </section>
  );
}

export function FilterPanel({ values }: { values: Values }) {
  return (
    <section className="panel filter-panel">
      <div className="section-head">
        <div>
          <h2>מצב המסנן</h2>
          <p className="muted">{num(values.filterDays) ? `${values.filterDays} ימים מדווחים` : 'זמן נותר לפי המטהר'}</p>
        </div>
        <span className="filter" dir="ltr">
          {num(values.filterRemaining) ? `${values.filterRemaining}%` : '—'}
        </span>
      </div>
      {num(values.filterRemaining) && (
        <progress className="filter-progress" aria-label="חיי המסנן" value={values.filterRemaining} max={100} />
      )}
    </section>
  );
}

export function ControlPanel({ panel }: { panel: Panel }) {
  const { device, online, disabled, command } = panel;
  const { values } = device;
  const mode = modeOf(device);
  const modeConfirmed = online && num(values.mode);
  // Use the standard MIoT level when reported; the vendor property is a fallback, never a second control.
  const levelField = num(values.fanLevel) ? 'fanLevel' : 'manualLevel';
  const level = values[levelField];
  return (
    <section className="panel control-panel">
      <div className="section-head">
        <div>
          <h2>שליטה במטהר</h2>
          <p className="muted">
            {values.power === true ? 'המטהר פועל' : values.power === false ? 'המטהר כבוי' : 'מצב הפעלה לא ידוע'}
          </p>
        </div>
        <PowerButton panel={panel} />
      </div>
      <ModeButtons panel={panel} />
      {num(mode) && !modeConfirmed && (
        <p className="mode-note" role="status">
          מצב אחרון ידוע · ממתין לקריאה עדכנית
        </p>
      )}
      {mode === 2 && (
        <div className="direct-controls favorite-controls">
          <RangeControl
            title="עוצמה מועדפת"
            value={num(values.favoriteLevel) ? values.favoriteLevel : undefined}
            min={0}
            max={11}
            format={coverage}
            unknown="לא נבחרה דרגה מדווחת"
            disabled={disabled('favoriteLevel')}
            commit={value => command('favoriteLevel', value)}
          />
          <p className="mode-note">שטח חדר משוער לפי דרגות Xiaomi Home. אפשר לבחור דרגה מחדש גם אחרי כיוון סל״ד.</p>
          <RangeControl
            title="מהירות מועדפת"
            value={num(values.favoriteSpeed) ? values.favoriteSpeed : undefined}
            min={200}
            max={2300}
            unit=" RPM"
            disabled={disabled('favoriteSpeed')}
            commit={value => command('favoriteSpeed', value)}
          />
          <p className="mode-note">כיוון סל״ד ישיר · אינו מבטיח התאמה לדרגת שטח מסוימת.</p>
        </div>
      )}
      {mode === 3 && (
        <div className="direct-controls level-controls">
          <Segments
            title="דרגת מאוורר"
            value={num(level) ? level : undefined}
            options={[1, 2, 3]}
            names={['נמוכה', 'בינונית', 'גבוהה']}
            disabled={disabled(levelField)}
            change={value => command(levelField, value)}
          />
          {!num(level) && <p className="mode-note">ממתין לקריאת דרגת המאוורר.</p>}
        </div>
      )}
    </section>
  );
}

const selectors = [
  { key: 'brightness', title: 'בהירות תצוגה', options: [0, 1, 2], names: ['כבויה', 'עמומה', 'מלאה'] },
  { key: 'temperatureUnit', title: 'יחידות תצוגה', options: [1, 2], names: ['צלזיוס', 'פרנהייט'] },
];

export function QuickSettings({ panel: { device, disabled, command } }: { panel: Panel }) {
  const { values } = device;
  if (!['sound', 'childLock', 'anion', 'brightness', 'temperatureUnit'].some(key => key in values)) return null;
  return (
    <section className="panel quick-settings">
      <h2>הגדרות מהירות</h2>
      {[
        { key: 'sound', name: 'צלילים' },
        { key: 'childLock', name: 'נעילת ילדים' },
        { key: 'anion', name: 'יונים שליליים' },
      ]
        .filter(item => bool(values[item.key]))
        .map(item => (
          <Toggle
            key={item.key}
            title={item.name}
            checked={Boolean(values[item.key])}
            disabled={disabled(item.key)}
            change={() => command(item.key, !values[item.key])}
          />
        ))}
      {selectors
        .filter(item => num(values[item.key]))
        .map(item => (
          <Segments
            key={item.key}
            title={item.title}
            value={Number(values[item.key])}
            options={item.options}
            names={item.names}
            disabled={disabled(item.key)}
            change={value => command(item.key, value)}
          />
        ))}
    </section>
  );
}
