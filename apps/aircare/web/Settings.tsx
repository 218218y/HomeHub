import { useState } from 'react';
import { num } from '../../../shared/ui/react/device-client.ts';
import { Section, Sign } from '../../../shared/ui/react/device-screens.tsx';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import type { Panel } from './Control.tsx';
import { Segments } from './controls.tsx';
import type { Device } from './contracts.ts';
import { signs } from './signs.ts';

const faultLabels: Record<number, string> = {
  0: 'תקין',
  1: 'תקלה בחיישן החלקיקים',
  2: 'תקלה בחיישן הטמפרטורה',
  3: 'תקלה בחיישן הלחות',
  4: 'לא הותקן מסנן',
};

function Maintenance({ panel }: { panel: Panel }) {
  const { values, checkedAt } = panel.device;
  const { fault, filterHours, motorRpm, targetRpm } = values;
  const data = [
    ['מכסה המסנן', typeof values.filterDoor === 'boolean' ? (values.filterDoor ? 'נדרשת בדיקה' : 'סגור') : undefined],
    ['אבחון עצמי', num(fault) ? (faultLabels[fault] ?? `קוד ${fault}`) : undefined],
    [
      'אתחול אחרון',
      num(values.rebootCause)
        ? ['חיבור לחשמל', 'אתחול משתמש', 'עדכון תוכנה', 'מנגנון התאוששות'][values.rebootCause]
        : undefined,
    ],
    ['שגיאות תקשורת פנימית (מצטבר)', num(values.busErrors) ? values.busErrors.toLocaleString('he-IL') : undefined],
    ['שימוש במסנן', num(filterHours) ? `${filterHours.toLocaleString('he-IL')} שעות` : undefined],
    ['מהירות נמדדת', num(motorRpm) ? `${motorRpm.toLocaleString('he-IL')} סל״ד` : undefined],
    ['מהירות יעד', num(targetRpm) ? `${targetRpm.toLocaleString('he-IL')} סל״ד` : undefined],
  ];
  if (data.every(([, value]) => value === undefined)) return null;
  return (
    <Section title="תחזוקה ואבחון">
      {!panel.online && (
        <p className="maintenance-note" role="status">
          מדידה אחרונה{checkedAt !== null && ` · ${nearTime(checkedAt * 1000)}`}
        </p>
      )}
      <dl className="maintenance-readings">
        {data.map(([label, value]) =>
          value === undefined ? null : (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ),
        )}
      </dl>
    </Section>
  );
}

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
          {panel && <Maintenance panel={panel} />}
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
