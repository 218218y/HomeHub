import { useEffect, useRef, useState } from 'react';
import { downloadJson, jsonObject, num, object } from '../../../shared/ui/react/device-client.ts';
import { Section } from '../../../shared/ui/react/device-screens.tsx';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, result, type Device } from './contracts.ts';
import { endpoint, heading } from './format.ts';

type Props = {
  devices: Device[];
  /** The device whose name is about to change. */
  named: string | undefined;
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
  display: { filter: string; theme: string };
  restoreDisplay: (display: Record<string, unknown>) => void;
};

export function Settings(props: Props) {
  const { devices, named, connected, viewOnly, operation } = props;
  return (
    <section className="screen">
      <header className="screen-head">
        <h2 data-page-entry>הגדרות</h2>
      </header>
      <HomeShortcutSettings devices={devices.map(item => ({ id: item.id, name: heading(item) }))} />
      <Section title="שמות וחדרים">
        <p>השם והחדר נשמרים כאן בלבד. השם שבמכשיר עצמו לא משתנה.</p>
        {devices.map(device => (
          <DeviceName
            key={[device.id, device.alias, device.room].join('/')}
            device={device}
            chosen={device.id === named}
            disabled={viewOnly || !connected || operation.busy}
            operation={operation}
          />
        ))}
        {!devices.length && <p>עדיין לא התגלו מכשירים.</p>}
      </Section>
      {!viewOnly && (
        <div className="settings-grid">
          <Diagnostics />
          <Backup {...props} />
        </div>
      )}
    </section>
  );
}

function DeviceName({
  device,
  chosen,
  disabled,
  operation,
}: {
  device: Device;
  chosen: boolean;
  disabled: boolean;
  operation: ReturnType<typeof useOperation>;
}) {
  const name = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (chosen) name.current?.focus();
  }, [chosen]);
  return (
    <form
      className="device-name"
      aria-label={heading(device)}
      onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void operation.perform(
          () =>
            api(endpoint(device, 'preferences'), result, 'PATCH', { alias: data.get('alias'), room: data.get('room') }),
          'ההגדרות נשמרו',
        );
      }}
    >
      <label>
        שם לתצוגה
        <input ref={name} name="alias" maxLength={70} defaultValue={device.alias} placeholder={device.name} />
      </label>
      <label>
        חדר
        <input name="room" maxLength={45} defaultValue={device.room} />
      </label>
      <button disabled={disabled}>שמירה</button>
    </form>
  );
}

function Diagnostics() {
  const [data, setData] = useState<Record<string, unknown>>();
  const [error, setError] = useState('');
  useEffect(() => {
    const stop = new AbortController();
    void api('diagnostics', jsonObject, 'GET', undefined, stop.signal)
      .then(setData)
      .catch((cause: Error) => {
        if (!stop.signal.aborted) setError(cause.message);
      });
    return () => stop.abort();
  }, []);
  if (!data)
    return (
      <Section title="אבחון חיבור">
        <p role="status">{error || 'טוען אבחון…'}</p>
      </Section>
    );
  return (
    <Section title="אבחון חיבור">
      <dl>
        {[
          ['גילוי', data.ready ? 'מאזין' : 'ממתין'],
          ['התאוששויות', String(data.discovery_restarts)],
          ['אחסון', data.storage_error ? 'נרשמה תקלה' : 'פעיל'],
          ['גרסה', String(data.version)],
          ['aioswitcher', String(data.aioswitcher)],
        ].map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <ul className="found">
        {Array.isArray(data.devices) &&
          data.devices.filter(object).map((device, index) => (
            <li key={index}>
              <bdi>{String(device.model)}</bdi>
              <span>
                {device.online ? 'זוהה' : 'לא זמין'} · TCP{' '}
                {device.tcp === null ? 'טרם נבדק' : device.tcp ? 'תקין' : 'נכשל'}
                {device.auth_required ? ' · נדרש מפתח' : ''}
              </span>
            </li>
          ))}
      </ul>
      <p>אם מכשיר אינו מתגלה, בדקו את הרשת המקומית וכללי UDP בחומת האש.</p>
      <button onClick={() => downloadJson('switcher-diagnostics.json', data)}>הורדת דוח</button>
    </Section>
  );
}

function Backup({ connected, operation, display, restoreDisplay }: Props) {
  const { ask, confirmation } = useConfirmation();
  const disabled = !connected || operation.busy;
  async function restore(file: File | undefined) {
    if (!file) return;
    if (file.size > 32000 || file.size === 0) return operation.setNotice('בחרו קובץ גיבוי JSON תקין.', true);
    if (!(await ask('לשחזר שמות, חדרים, מועדפים והעדפות תצוגה?'))) return;
    void operation.perform(
      async () => {
        const backup: unknown = JSON.parse(await file.text());
        if (!object(backup)) throw new Error('קובץ הגיבוי אינו תקין.');
        const reply = await api('backup', jsonObject, 'PUT', { version: backup.version, devices: backup.devices });
        if (object(backup.display)) restoreDisplay(backup.display);
        return reply;
      },
      ({ restored }) => (num(restored) ? 'שוחזרו העדפות עבור ' + restored + ' מכשירים מוכרים.' : 'השחזור הסתיים.'),
    );
  }
  return (
    <Section title="גיבוי ושחזור">
      <p>הגיבוי כולל שמות, חדרים, מועדפים ותצוגה. התזמונים שמורים במכשירים עצמם.</p>
      <div className="actions">
        <button
          disabled={operation.busy}
          onClick={() =>
            void operation.perform(async () =>
              downloadJson('switcher-backup.json', { ...(await api('backup', jsonObject)), display }),
            )
          }
        >
          הורדת גיבוי
        </button>
        <label className="button file" data-disabled={disabled}>
          שחזור מגיבוי
          <input
            type="file"
            accept=".json,application/json"
            disabled={disabled}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              void restore(file);
            }}
          />
        </label>
      </div>
      {confirmation}
    </Section>
  );
}
