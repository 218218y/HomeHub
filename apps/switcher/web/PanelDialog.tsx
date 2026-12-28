import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { downloadJson, jsonObject, num, object } from '../../../shared/ui/react/device-client.ts';
import { DeviceDialog, type useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { AutoShutdown } from './AutoShutdown.tsx';
import { api, dateTime, labels, result } from './contracts.ts';
import type { ActionEvent, Device } from './contracts.ts';
import { endpoint, heading, resultText } from './format.ts';
import { Diagnostics, History } from './Records.tsx';
import { Calendar, Schedules } from './Schedules.tsx';

export type Panel =
  | { kind: 'settings' | 'timer' | 'auto' | 'schedule'; id: string }
  | { kind: 'calendar' | 'alerts' | 'history' | 'diagnostics' | 'backup' };

const titles = {
  settings: 'הגדרות מכשיר',
  timer: 'טיימר במכשיר',
  auto: 'כיבוי אוטומטי בשקע',
  schedule: 'תזמונים במכשיר',
  calendar: 'לוח תזמונים',
  alerts: 'התראות פתוחות',
  history: 'יומן פעולות',
  diagnostics: 'אבחון חיבור',
  backup: 'גיבוי ושחזור',
};

/** The window that opens over the devices: the settings of one of them, or a page that covers all. */
export function PanelDialog({
  panel,
  show,
  devices,
  alerts,
  connected,
  viewOnly,
  operation,
  power,
  refresh,
  display,
  restoreDisplay,
}: {
  panel: Panel;
  show: (panel: Panel | undefined) => void;
  devices: Device[];
  alerts: ActionEvent[];
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
  power: (device: Device, on: boolean, minutes?: number) => Promise<unknown>;
  refresh: (id: string) => void;
  display: { filter: string; theme: string };
  restoreDisplay: (display: Record<string, unknown>) => void;
}) {
  const { ask, confirmation } = useConfirmation();
  const selected = 'id' in panel ? devices.find(device => device.id === panel.id) : undefined;
  return (
    <DeviceDialog
      title={titles[panel.kind] + (selected ? ' · ' + heading(selected) : '')}
      close={() => show(undefined)}
    >
      {panel.kind === 'settings' && (
        <HomeShortcutSettings devices={devices.map(item => ({ id: item.id, name: heading(item) }))} />
      )}
      {panel.kind === 'settings' && selected && (
        <form
          className="fields"
          onSubmit={e => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            void operation.perform(async () => {
              await api(endpoint(selected, 'preferences'), result, 'PATCH', {
                alias: data.get('alias'),
                room: data.get('room'),
              });
              show(undefined);
            }, 'ההגדרות נשמרו');
          }}
        >
          <label>
            שם לתצוגה
            <input name="alias" maxLength={70} defaultValue={selected.alias} placeholder={selected.name} />
          </label>
          <label>
            חדר
            <input name="room" maxLength={45} defaultValue={selected.room} />
          </label>
          <button disabled={viewOnly || !connected || operation.busy}>שמירה</button>
        </form>
      )}
      {panel.kind === 'timer' && selected && (
        <form
          className="fields"
          onSubmit={e => {
            e.preventDefault();
            void power(selected, true, Number(new FormData(e.currentTarget).get('minutes')));
          }}
        >
          <label>
            משך ההפעלה בדקות
            <input type="number" name="minutes" min="1" max="180" required defaultValue={30} />
          </label>
          <button disabled={viewOnly || !connected || !selected.online || selected.busy || operation.busy}>
            הפעלה עם טיימר
          </button>
        </form>
      )}
      {panel.kind === 'auto' && selected && (
        <AutoShutdown
          key={selected.id}
          device={selected}
          connected={connected && selected.online}
          writable={!viewOnly}
          operation={operation}
          ask={ask}
        />
      )}
      {panel.kind === 'schedule' && selected && (
        <Schedules
          key={selected.id}
          device={selected}
          connected={connected}
          writable={!viewOnly}
          operation={operation}
          ask={ask}
        />
      )}
      {panel.kind === 'calendar' && (
        <Calendar devices={devices} connected={connected} open={id => show({ kind: 'schedule', id })} />
      )}
      {panel.kind === 'history' && <History />}
      {panel.kind === 'diagnostics' && <Diagnostics />}
      {panel.kind === 'alerts' && (
        <ul className="schedule-list">
          {alerts.length ? (
            alerts.map(event => (
              <li key={event.id}>
                <div>
                  {event.name} · {labels[event.action] ?? event.action}
                  <small>
                    {dateTime.format(event.at * 1000)} · {resultText(event)}
                  </small>
                </div>
                <div className="schedule-actions">
                  {['off', 'on', 'timer'].includes(event.action) && (
                    <button disabled={!connected || operation.busy} onClick={() => refresh(event.device_id)}>
                      בדוק מצב
                    </button>
                  )}
                  <button
                    disabled={!connected || viewOnly || operation.busy}
                    onClick={async () => {
                      if (await ask('לסגור את ההתראה לאחר בדיקת המכשיר?'))
                        void operation.perform(() => api(`alerts/${event.id}`, result, 'PATCH', {}), 'ההתראה נסגרה');
                    }}
                  >
                    סגירה לאחר בדיקה
                  </button>
                </div>
              </li>
            ))
          ) : (
            <li>אין התראות פתוחות.</li>
          )}
        </ul>
      )}
      {panel.kind === 'backup' && (
        <>
          <p>גיבוי שמות, חדרים, מועדפים ותצוגה. התזמונים נשמרים במכשירים.</p>
          <button
            disabled={operation.busy}
            onClick={() =>
              void operation.perform(async () =>
                downloadJson('switcher-backup.json', {
                  ...(await api('backup', jsonObject)),
                  display,
                }),
              )
            }
          >
            הורדת גיבוי
          </button>
          <form
            className="fields"
            onSubmit={async e => {
              e.preventDefault();
              const file = new FormData(e.currentTarget).get('file');
              if (!(file instanceof File) || file.size > 32000 || file.size === 0) {
                operation.setNotice('בחרו קובץ גיבוי JSON תקין.', true);
                return;
              }
              if (!(await ask('לשחזר שמות, חדרים, מועדפים והעדפות תצוגה?'))) return;
              void operation.perform(
                async () => {
                  const backup: unknown = JSON.parse(await file.text());
                  if (!object(backup)) throw new Error('קובץ הגיבוי אינו תקין.');
                  const reply = await api('backup', jsonObject, 'PUT', {
                    version: backup.version,
                    devices: backup.devices,
                  });
                  if (object(backup.display)) restoreDisplay(backup.display);
                  return reply;
                },
                ({ restored }) =>
                  num(restored) ? 'שוחזרו העדפות עבור ' + restored + ' מכשירים מוכרים.' : 'השחזור הסתיים.',
              );
            }}
          >
            <label>
              בחירת קובץ גיבוי
              <input type="file" name="file" accept=".json,application/json" required />
            </label>
            <button disabled={!connected || operation.busy}>שחזור העדפות</button>
          </form>
        </>
      )}
      {confirmation}
    </DeviceDialog>
  );
}
