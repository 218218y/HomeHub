// The full control of one air conditioner. What is used every day stands on the surface that has the colour of the
// unit; everything else is beside it.
import { useState } from 'react';
import {
  Clock3,
  Fan,
  Headphones,
  Leaf,
  Lightbulb,
  Lock,
  Moon,
  Thermometer,
  TriangleAlert,
  Wind,
  Zap,
} from 'lucide-react';
import { fans, modeHints, modes, settingHints, type Action, type Device } from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';
import { climateModes } from '../../../shared/ui/react/climate-mode.mts';
import { Hint } from '../../../shared/ui/react/Hint';
import { deviceState, DeviceStatus, modeIcons, PowerButton, TemperatureReadings } from './DeviceCard';
import { CloseButton, Dialog } from './Modal';
import { SwingPicker } from './SwingPicker';
import { TemperatureDial } from './TemperatureDial';

type Controls = { device: Device; disabled: boolean; control: (action: Action) => void };

const features = {
  health: { label: 'מצב בריאות', Icon: Leaf },
  sleep: { label: 'שינה', Icon: Moon },
  display: { label: 'תצוגה', Icon: Lightbulb },
  energy: { label: 'חיסכון', Icon: Leaf },
  xfan: { label: 'X-Fan', Icon: Fan },
  air: { label: 'אוויר', Icon: Wind },
  ifeel: { label: 'I-Feel', Icon: Thermometer },
  lock: { label: 'נעילה', Icon: Lock },
} as const;

function ModePicker({ device, disabled, control }: Controls) {
  if (!device.capabilities.includes('mode')) return null;
  return (
    <fieldset className="control-group mode-tiles" disabled={disabled}>
      <legend>מצב עבודה</legend>
      <div className="control-rail">
        {modeIcons.map((Icon, mode) => (
          <Hint key={mode} text={modeHints[mode] ?? ''}>
            {described => (
              <button
                type="button"
                {...described}
                data-climate={climateModes[mode]}
                aria-pressed={device.state.mode === mode}
                onClick={() => control({ mode })}
              >
                <Icon size={22} aria-hidden="true" />
                {modes[mode]}
              </button>
            )}
          </Hint>
        ))}
      </div>
    </fieldset>
  );
}

function FanPicker({ device: { capabilities, state }, disabled, control }: Controls) {
  const [speeds, quiet, turbo] = ['fan', 'quiet', 'turbo'].map(key => capabilities.includes(key));
  if (!speeds && !quiet && !turbo) return null;
  return (
    <fieldset className="control-group fan-picker" disabled={disabled}>
      <legend>מהירות מפוח</legend>
      {speeds && (
        <div className="control-rail fan-steps">
          {fans.map((label, value) =>
            value === 0 ? (
              <Hint key={value} text={settingHints.fan}>
                {described => (
                  <button
                    type="button"
                    {...described}
                    aria-pressed={state.fan === value}
                    onClick={() => control({ fan: value })}
                  >
                    <Fan size={20} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                )}
              </Hint>
            ) : (
              <button
                type="button"
                key={value}
                aria-pressed={state.fan === value}
                onClick={() => control({ fan: value })}
                aria-label={`מהירות ${label}`}
                title={`מהירות ${label}`}
              >
                <i aria-hidden="true" data-filled={value <= Number(state.fan)} style={{ height: 4 + value * 4 }} />
                <span>{label}</span>
              </button>
            ),
          )}
        </div>
      )}
      {(quiet || turbo) && (
        <div className="fan-extras">
          {quiet && (
            <Hint text={settingHints.quiet}>
              {described => (
                <button
                  type="button"
                  {...described}
                  aria-pressed={Boolean(state.quiet)}
                  onClick={() => control({ quiet: state.quiet ? 0 : 2 })}
                >
                  <Headphones size={17} aria-hidden="true" />
                  שקט
                </button>
              )}
            </Hint>
          )}
          {turbo && (
            <Hint text={settingHints.turbo}>
              {described => (
                <button
                  type="button"
                  {...described}
                  aria-pressed={Boolean(state.turbo)}
                  onClick={() => control({ turbo: state.turbo ? 0 : 1 })}
                >
                  <Zap size={17} aria-hidden="true" />
                  טורבו
                </button>
              )}
            </Hint>
          )}
        </div>
      )}
    </fieldset>
  );
}

function FeatureTiles({ device, disabled, control }: Controls) {
  const offered = (Object.keys(features) as (keyof typeof features)[]).filter(key => device.capabilities.includes(key));
  if (!offered.length) return null;
  return (
    <fieldset className="control-group feature-tiles" disabled={disabled}>
      <legend>פונקציות נוספות</legend>
      <div>
        {offered.map(key => {
          const { label, Icon } = features[key];
          const on = key === 'health' ? device.state.health === 1 : Boolean(device.state[key]);
          return (
            <Hint key={key} text={settingHints[key]}>
              {described => (
                <button
                  type="button"
                  {...described}
                  aria-pressed={on}
                  onClick={() => control({ [key]: device.state[key] ? 0 : 1 })}
                >
                  <Icon size={18} aria-hidden="true" />
                  {label}
                </button>
              )}
            </Hint>
          );
        })}
      </div>
    </fieldset>
  );
}

function DeviceNotes({ state }: { state: Device['state'] }) {
  return (
    <>
      {state.fault !== undefined && String(state.fault) !== '0' && (
        <p className="control-note fault">
          <TriangleAlert size={17} aria-hidden="true" />
          <span>
            קוד תקלה <bdi>{String(state.fault)}</bdi>
          </span>
        </p>
      )}
      {state.timer_on || state.timer_off ? (
        <p className="control-note">
          <Clock3 size={17} aria-hidden="true" />
          <span>
            טיימר פנימי פעיל
            {state.timer_on && state.timer_on_minutes ? ` · הפעלה בעוד ${state.timer_on_minutes} דקות` : ''}
            {state.timer_off && state.timer_off_minutes ? ` · כיבוי בעוד ${state.timer_off_minutes} דקות` : ''}
          </span>
        </p>
      ) : null}
    </>
  );
}

type Details = Pick<Device, 'name' | 'area' | 'favorite'>;

function DeviceDetails({ device, save }: { device: Device; save: (details: Details) => Promise<unknown> }) {
  const [name, setName] = useState(device.name);
  const [area, setArea] = useState(device.area);
  return (
    <section className="control-group device-details" aria-label="פרטי המזגן">
      <h3>פרטי המזגן</h3>
      <form
        onSubmit={e => {
          e.preventDefault();
          void save({ name, area, favorite: device.favorite });
        }}
      >
        <label>
          שם המזגן
          <input required maxLength={80} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label>
          חדר, קומה או אזור
          <input maxLength={80} value={area} onChange={e => setArea(e.target.value)} />
        </label>
        <button className="secondary">שמירת פרטים</button>
      </form>
    </section>
  );
}

export function DeviceControl({
  d,
  pending,
  control,
  save,
  close,
}: {
  d: Device;
  pending: boolean;
  control: (action: Action) => void;
  save?: (details: Details) => Promise<unknown>;
  close: () => void;
}) {
  const disabled = viewOnlyPage() || pending || !d.online;
  const controls = { device: d, disabled, control };
  return (
    <Dialog close={close} className="climate-dialog">
      <CloseButton close={close} />
      <div className="climate-control" data-climate={deviceState(d, true).tone} aria-busy={pending}>
        <section className="control-main climate-surface" aria-label="מצב המזגן">
          <div className="control-head">
            <PowerButton device={d} label="הפעלה או כיבוי" disabled={disabled} control={control} />
            <div>
              <h2 id="modal-title">{d.name}</h2>
              {d.area && <p>{d.area}</p>}
            </div>
          </div>
          <TemperatureDial device={d} disabled={disabled} pending={pending} control={control}>
            <DeviceStatus device={d} pending={pending} />
          </TemperatureDial>
          <TemperatureReadings device={d} />
          <ModePicker {...controls} />
          <FanPicker {...controls} />
        </section>
        <div className="control-more">
          <p className="control-connection">
            <i className={d.online ? 'live-dot' : 'offline-dot'} />
            {d.online ? 'מחובר ברשת המקומית' : 'נתונים אחרונים · לא זמין'}
          </p>
          <DeviceNotes state={d.state} />
          <div className="swing-pickers">
            {(['vertical', 'horizontal'] as const)
              .filter(axis => d.capabilities.includes(axis))
              .map(axis => (
                <SwingPicker
                  key={axis}
                  axis={axis}
                  selected={Number(d.state[axis])}
                  disabled={disabled}
                  change={value => control({ [axis]: value })}
                />
              ))}
          </div>
          <FeatureTiles {...controls} />
          {save && <DeviceDetails device={d} save={save} />}
        </div>
      </div>
    </Dialog>
  );
}
