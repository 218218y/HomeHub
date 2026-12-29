import { useState } from 'react';
import { num } from '../../../shared/ui/react/device-client.ts';
import { Section, Sign } from '../../../shared/ui/react/device-screens.tsx';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import type { Panel } from './Control.tsx';
import { Segments } from './controls.tsx';
import type { Device } from './contracts.ts';
import { signs } from './signs.ts';

export function Settings({
  panel,
  devices,
  control,
  busy,
  add,
  reconnect,
  edit,
  remove,
}: {
  panel: Panel | undefined;
  devices: Device[];
  control: boolean;
  busy: boolean;
  add: () => void;
  reconnect: () => void;
  edit: () => void;
  remove: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const device = panel?.device;
  const { temperatureUnit, filterRemaining, filterDays } = device?.values ?? {};
  return (
    <section className="screen">
      <header className="screen-head">
        <h2 data-page-entry>הגדרות</h2>
        {control && (
          <button type="button" className="primary" disabled={busy} onClick={add}>
            <Sign path={signs.add} />
            הוספת מטהר
          </button>
        )}
      </header>
      {devices.length > 0 && <HomeShortcutSettings devices={devices} />}
      {device && (
        <div className="settings-grid">
          <Section title="פרטי המטהר">
            <dl>
              <div>
                <dt>דגם</dt>
                <dd dir="ltr">{device.model}</dd>
              </div>
              <div>
                <dt>כתובת</dt>
                <dd dir="ltr">{device.ip}</dd>
              </div>
              {num(filterRemaining) && (
                <div>
                  <dt>מסנן</dt>
                  <dd>
                    <bdi dir="ltr">{filterRemaining}%</bdi>
                    {num(filterDays) && ` · ${filterDays} ימים`}
                  </dd>
                </div>
              )}
            </dl>
            {num(temperatureUnit) && (
              <Segments
                title="יחידות טמפרטורה בתצוגת המטהר"
                value={temperatureUnit}
                options={[1, 2]}
                names={['צלזיוס', 'פרנהייט']}
                disabled={panel.disabled('temperatureUnit')}
                change={value => panel.command('temperatureUnit', value)}
              />
            )}
          </Section>
          {control && (
            <Section title="חיבור המטהר">
              <p>אם המטהר הוחלף או קיבל כתובת חדשה, חברו אותו שוב מהחשבון.</p>
              <div className="actions">
                <button disabled={busy} onClick={reconnect}>
                  עדכון מחשבון Xiaomi
                </button>
                <button disabled={busy} onClick={edit}>
                  עדכון ידני
                </button>
                {confirm ? (
                  <button className="danger" disabled={busy} onClick={remove}>
                    אישור הסרה מ־HomeHub
                  </button>
                ) : (
                  <button onClick={() => setConfirm(true)}>הסרת מטהר</button>
                )}
              </div>
            </Section>
          )}
        </div>
      )}
    </section>
  );
}
