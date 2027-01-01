// The first screen: the air of the purifier that was chosen, and what is done with it every day.
import { FilterReminder } from './FilterReminder.tsx';
import { bool, num } from '../../../shared/ui/react/device-client.ts';
import { Sign } from '../../../shared/ui/react/device-screens.tsx';
import { clockTime } from '../../../shared/ui/react/near-time.ts';
import type { usePageRole } from '../../../shared/ui/react/usePageRole.ts';
import type { usePolling } from '../../../shared/ui/react/usePolling.ts';
import { AirGauge, Stream, qualityOf } from './Air.tsx';
import { modeNames, type Device } from './contracts.ts';
import { ModeIcon, RangeControl, Segments, Toggle, coverage } from './controls.tsx';
import { History } from './History.tsx';
import { signs } from './signs.ts';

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

/** Why the purifier cannot be controlled now, or nothing. */
function connectionHint(device: Device, stream: Feed) {
  if (stream.freshness === 'refreshing') return 'קורא את מצב המטהר. השליטה תיפתח מיד אחרי הקריאה.';
  if (stream.freshness !== 'current') return 'אין תשובה משירות AirCare. בדקו שהוא פעיל במחשב הבית.';
  return {
    offline: 'המטהר לא ענה ברשת הביתית. בדקו שהוא מחובר לחשמל, ואת הכתובת שלו במסך ההגדרות.',
    needsAuthorization: 'לא ניתן לקרוא את הרשאת המטהר. חברו אותו מחדש במסך ההגדרות.',
    identityMismatch: 'בכתובת השמורה נמצא מכשיר אחר. עדכנו את החיבור במסך ההגדרות.',
    waiting: 'ממתין לקריאה ראשונה מהמטהר.',
    pendingVerification: 'החיבור למטהר ממתין לאימות. השלימו אותו במסך ההגדרות.',
    stale: 'המדידה האחרונה אינה עדכנית. נסו לרענן.',
    unverified: 'הפעולה האחרונה לא אומתה. רעננו את המצב לפני פקודה נוספת.',
    online: '',
  }[device.availability];
}

function measure(values: Values, key: string, unit: string, digits?: number) {
  const value = values[key];
  return num(value) ? `${digits === undefined ? value : value.toFixed(digits)}${unit}` : '—';
}

/** The mode that the purifier reported, or the last one that is known. */
const modeOf = ({ values, lastMode }: Device) => (num(values.mode) ? values.mode : lastMode);

function PowerButton({ panel: { device, disabled, command } }: { panel: Panel }) {
  const { power } = device.values;
  if (!bool(power)) return null;
  return (
    <button
      className="power-button"
      type="button"
      aria-label={power ? 'כיבוי' : 'הפעלה'}
      aria-pressed={power}
      disabled={disabled('power')}
      onClick={() => command('power', !power)}
    >
      <Sign path={signs.power} />
    </button>
  );
}

function Metrics({ values }: { values: Values }) {
  const { filterRemaining, filterDays } = values;
  return (
    <dl className="metrics">
      {[
        ['טמפרטורה', signs.temperature, measure(values, 'temperature', '°C', 1)],
        ['לחות', signs.humidity, measure(values, 'humidity', '%')],
        ['סל״ד', signs.fan, measure(values, 'motorRpm', '')],
        ['מסנן', signs.filter, measure(values, 'filterRemaining', '%')],
      ].map(([title, sign, value]) => (
        <div key={title}>
          <dt>
            <Sign path={sign!} />
            {title}
          </dt>
          <dd dir="ltr">
            {value}
            {sign === signs.filter && num(filterRemaining) && (
              <progress
                aria-label="חיי המסנן"
                title={num(filterDays) ? `${filterDays} ימים לפי המטהר` : undefined}
                value={filterRemaining}
                max={100}
              />
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function AirPanel({
  panel,
  role,
  refresh,
}: {
  panel: Panel;
  role: ReturnType<typeof usePageRole>;
  refresh: { disabled: boolean; run: () => void };
}) {
  const { device, stream, online } = panel;
  const { values, checkedAt } = device;
  const quality = qualityOf(values, online);
  const mode = modeOf(device);
  const hint = connectionHint(device, stream);
  const state =
    values.power === true
      ? `פועל${num(mode) ? ' · ' + modeNames[mode] : ''}`
      : values.power === false
        ? 'כבוי'
        : 'מצב הפעלה לא ידוע';
  return (
    <section className="panel air" data-air-quality={quality} aria-label="איכות האוויר">
      <Stream values={values} online={online} />
      <header>
        <div>
          <h2>{device.name}</h2>
          <p>
            {[device.room !== device.name && device.room, online ? state : 'מצב אחרון: ' + state]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        <PowerButton panel={panel} />
      </header>
      <AirGauge values={values} quality={quality} />
      <div className="freshness">
        <span>
          {checkedAt === null
            ? 'אין עדיין מדידה'
            : `${online ? 'נמדד' : 'נמדד לאחרונה'} ב־${clockTime(checkedAt * 1000)}`}
        </span>
        <button
          type="button"
          className="key"
          aria-label="רענון מצב"
          title="רענון מצב"
          disabled={refresh.disabled}
          onClick={refresh.run}
        >
          <Sign path={signs.refresh} />
        </button>
      </div>
      {hint && (
        <p className="mode-note" role="status">
          {hint}
        </p>
      )}
      {role !== 'control' && (
        <p className="mode-note" role="status">
          {role === 'view'
            ? 'החשבון מחובר בהרשאת צפייה בלבד.'
            : 'לא התקבלה הרשאת שליטה. בדקו שהפלטפורמה ו־AirCare מעודכנים וחזרו לדף הבית.'}
        </p>
      )}
      {online && values.filterDoor === true && (
        <p className="mode-note" role="alert">
          התקבל חיווי חריג ממכסה המסנן. בדקו שהמכסה התחתון סגור והמסנן יושב במקומו.
        </p>
      )}
      <Metrics values={values} />
      <FilterReminder key={device.id} device={device} online={online} />
    </section>
  );
}

/** How strong the purifier works, in the way that the chosen mode lets it be set. */
function Strength({ panel, mode }: { panel: Panel; mode: number }) {
  const { device, online, disabled, command } = panel;
  const { values } = device;
  if (mode === 2)
    return (
      <div className="strength">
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
        <RangeControl
          title="מהירות מועדפת"
          value={num(values.favoriteSpeed) ? values.favoriteSpeed : undefined}
          min={200}
          max={2300}
          unit=" RPM"
          disabled={disabled('favoriteSpeed')}
          commit={value => command('favoriteSpeed', value)}
        />
        <p className="mode-note">שטח החדר משוער. כיוון המהירות ישיר, ולא תמיד מתאים לדרגת שטח.</p>
      </div>
    );
  if (mode === 3) {
    // Use the standard MIoT level when reported; the vendor property is a fallback, never a second control.
    const field = num(values.fanLevel) ? 'fanLevel' : 'manualLevel';
    const level = values[field];
    return (
      <div className="strength">
        <Segments
          title="דרגת מאוורר"
          value={num(level) ? level : undefined}
          options={[1, 2, 3]}
          names={['נמוכה', 'בינונית', 'גבוהה']}
          disabled={disabled(field)}
          change={value => command(field, value)}
        />
        {!num(level) && <p className="mode-note">ממתין לקריאת דרגת המאוורר.</p>}
      </div>
    );
  }
  if (!online) return null;
  if (values.power === false) return <p className="mode-note">המטהר כבוי. המצב שנבחר יפעל כשהוא יודלק.</p>;
  return <p className="mode-note">{mode === 1 ? 'פעולה שקטה ללילה.' : 'המטהר קובע את המהירות לפי איכות האוויר.'}</p>;
}

function ControlPanel({ panel }: { panel: Panel }) {
  const { device, online, disabled, command } = panel;
  const mode = modeOf(device);
  if (!num(mode)) return null;
  return (
    <section className="panel control-panel" aria-label="מצב ועוצמה">
      <div className="modes" role="group" aria-label="מצב פעולה">
        {modeNames.map((name, index) => (
          <button
            key={name}
            type="button"
            aria-pressed={mode === index}
            disabled={disabled('mode')}
            onClick={() => command('mode', index)}
          >
            <ModeIcon mode={index} />
            {name}
          </button>
        ))}
      </div>
      {!(online && num(device.values.mode)) && (
        <p className="mode-note" role="status">
          מצב אחרון ידוע · ממתין לקריאה עדכנית
        </p>
      )}
      <Strength panel={panel} mode={mode} />
    </section>
  );
}

const switches = [
  { key: 'sound', name: 'צלילים', sign: signs.sound },
  { key: 'childLock', name: 'נעילת ילדים', sign: signs.lock },
  { key: 'anion', name: 'יונים שליליים', sign: signs.ions },
];

function QuickSettings({ panel: { device, disabled, command } }: { panel: Panel }) {
  const { values } = device;
  const offered = switches.filter(item => bool(values[item.key]));
  if (!offered.length && !num(values.brightness)) return null;
  return (
    <section className="panel quick-settings" aria-label="הגדרות מהירות">
      {offered.length > 0 && (
        <div className="toggles">
          {offered.map(item => (
            <Toggle
              key={item.key}
              title={item.name}
              sign={item.sign}
              checked={Boolean(values[item.key])}
              disabled={disabled(item.key)}
              change={() => command(item.key, !values[item.key])}
            />
          ))}
        </div>
      )}
      {num(values.brightness) && (
        <Segments
          title="בהירות תצוגה"
          value={values.brightness}
          options={[0, 1, 2]}
          names={['כבויה', 'עמומה', 'מלאה']}
          disabled={disabled('brightness')}
          change={value => command('brightness', value)}
        />
      )}
    </section>
  );
}

export function Control({
  panel,
  role,
  refresh,
}: {
  panel: Panel;
  role: ReturnType<typeof usePageRole>;
  refresh: { disabled: boolean; run: () => void };
}) {
  const { id } = panel.device;
  return (
    <div className="dashboard">
      <AirPanel panel={panel} role={role} refresh={refresh} />
      <ControlPanel key={'control-' + id} panel={panel} />
      <QuickSettings key={'quick-' + id} panel={panel} />
      <History key={'history-' + id} id={id} />
    </div>
  );
}
