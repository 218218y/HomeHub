import { useState } from 'react';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { downloadJson, jsonObject } from '../../../shared/ui/react/device-client.ts';
import { Section } from '../../../shared/ui/react/device-screens.tsx';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, result } from './contracts.ts';
import type { Overview } from './contracts.ts';
import { NativeTimer } from './NativeTimer.tsx';
import { describe } from './usePreview.ts';

type Props = {
  data: Overview | undefined;
  viewOnly: boolean;
  liveUnavailable: boolean;
  editDisabled: boolean;
  operation: ReturnType<typeof useOperation>;
  mutate: (path: string, method: string, body: unknown, feedback: string) => Promise<unknown>;
};

export function Settings(props: Props) {
  const { data, viewOnly, liveUnavailable, operation } = props;
  const { ask, confirmation } = useConfirmation();
  return (
    <section className="screen">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>הגדרות</h2>
        </div>
      </header>
      <HomeShortcutSettings devices={data?.device ? [{ id: data.device.id, name: data.name }] : []} />
      <div className="settings-grid">
        <LampSettings {...props} />
        <LightSteps {...props} />
        <Section title="טיימר בהתקן וברירת מחדל">
          {data?.device && (
            <NativeTimer
              key={data.device.id}
              id={data.device.id}
              writable={!viewOnly}
              enabled={!liveUnavailable && data.device.commands.includes('cron_get')}
              operation={operation}
            />
          )}
          <PowerOnDefault {...props} ask={ask} />
        </Section>
        {data?.device && <Flows key={data.device.id} {...props} id={data.device.id} commands={data.device.commands} />}
        <Backup {...props} ask={ask} />
        <Section title="האפליקציה המקורית">
          <p>אפשר להפעיל פרופיל באפליקציה המקורית ולשמור את המצב כאן. תזמונים מקוריים מנוהלים באפליקציה שבה נוצרו.</p>
        </Section>
      </div>
      {confirmation}
    </section>
  );
}

function LampSettings({ data, editDisabled, operation, mutate }: Props) {
  return (
    <Section title="המנורה">
      {data?.device ? (
        <dl>
          {[
            ['דגם', data.device.model],
            ['קושחה', data.device.firmware],
            ['כתובת', data.device.ip],
          ].map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd dir="ltr">{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p>ממתין לזיהוי המנורה</p>
      )}
      <form
        className="with-button"
        onSubmit={event => {
          event.preventDefault();
          if (data?.device)
            void mutate(
              '/devices/' + data.device.id + '/name',
              'PATCH',
              { name: new FormData(event.currentTarget).get('name') },
              'השם נשמר',
            );
        }}
      >
        <label>
          שם המנורה
          <input key={data?.name} name="name" required maxLength={80} defaultValue={data?.name} />
        </label>
        <button disabled={editDisabled || !data?.device}>שינוי שם</button>
      </form>
      <form
        className="with-button"
        onSubmit={event => {
          event.preventDefault();
          const address = String(new FormData(event.currentTarget).get('address') ?? '').trim();
          void operation.perform(
            () => api('/discovery', jsonObject, 'POST', address ? { address } : {}),
            reply =>
              reply.discovered ? 'החיפוש הושלם' : 'לא התקבלה תשובת גילוי. בדקו את LAN Control ואת כתובת המנורה.',
          );
        }}
      >
        <label>
          כתובת IP אופציונלית
          <input name="address" dir="ltr" maxLength={15} inputMode="decimal" />
        </label>
        <button disabled={editDisabled}>גילוי מנורה</button>
      </form>
    </Section>
  );
}

type Ask = ReturnType<typeof useConfirmation>['ask'];

function PowerOnDefault({ data, viewOnly, liveUnavailable, operation, ask }: Props & { ask: Ask }) {
  return (
    <button
      disabled={
        viewOnly ||
        liveUnavailable ||
        !data?.device?.commands.some(item => item === 'set_default' || item === 'bg_set_default')
      }
      onClick={async () => {
        if (data?.device && (await ask('לשמור בהתקן את מצב הערוצים הדולקים לאחר חזרת החשמל?')))
          void operation.perform(
            () => api('/devices/' + data.device!.id + '/power-on-default', result, 'POST'),
            describe,
          );
      }}
    >
      שמור מצב כברירת מחדל בהתקן
    </button>
  );
}

function Backup({ data, viewOnly, editDisabled, operation, ask }: Props & { ask: Ask }) {
  return (
    <Section title="גיבוי ואבחון">
      <p>הגיבוי כולל את הפרופילים ואת התזמונים המקומיים.</p>
      <div className="actions">
        <button
          disabled={viewOnly}
          onClick={() =>
            void operation.perform(async () => downloadJson('lighting-backup.json', await api('/backup', jsonObject)))
          }
        >
          ייצוא גיבוי
        </button>
        <label className="button file" data-disabled={editDisabled}>
          ייבוא גיבוי
          <input
            type="file"
            accept=".json,application/json"
            disabled={editDisabled}
            onChange={async event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file || !(await ask('להחליף פרופילים ותזמונים מקומיים בנתוני הגיבוי?'))) return;
              void operation.perform(async () => {
                if (file.size > 256 * 1024) throw new Error('קובץ הגיבוי גדול מדי');
                await api('/backup', jsonObject, 'POST', JSON.parse(await file.text()));
              }, 'הגיבוי שוחזר');
            }}
          />
        </label>
        <button
          onClick={() =>
            downloadJson('lighting-diagnostics.json', {
              ...data,
              profiles: undefined,
              schedules: undefined,
              history: undefined,
            })
          }
        >
          דוח אבחון
        </button>
      </div>
    </Section>
  );
}

function Flows({ commands, id, viewOnly, operation, liveUnavailable }: Props & { id: string; commands: string[] }) {
  const [minutes, setMinutes] = useState(5);
  const channels = ['main', 'ambient'].filter(c =>
    ['start_cf', 'stop_cf'].every(m => commands.includes((c === 'main' ? '' : 'bg_') + m)),
  );
  if (!channels.length || !commands.includes('get_prop')) return null;
  function send(channel: string, effect: string) {
    void operation.perform(
      () => api('/devices/' + id + '/flow', result, 'POST', { minutes, channel, effect }),
      r =>
        r.status === 'verified' ? (effect === 'stop' ? 'הרצף נעצר' : 'הרצף התחיל במנורה') : 'מצב הרצף לא אומת במנורה',
      r => r.status !== 'verified',
    );
  }
  return (
    <Section title="זריחה ושקיעה">
      <p>בחרו ערוץ דולק. זריחה מתחילה בעוצמה נמוכה ומגיעה למלוא העוצמה. שקיעה מעמעמת ומכבה את הערוץ.</p>
      <label>
        משך המעבר
        <select value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
          {[1, 5, 15, 30].map(m => (
            <option key={m} value={m}>
              {m === 1 ? 'דקה' : m + ' דקות'}
            </option>
          ))}
        </select>
      </label>
      {channels.map(c => (
        <fieldset key={c} className="flow-channel" disabled={viewOnly || operation.busy || liveUnavailable}>
          <legend>{c === 'main' ? 'תאורה ראשית' : 'הילה'}</legend>
          <button onClick={() => send(c, 'sunrise')}>זריחה</button>
          <button onClick={() => send(c, 'sunset')}>שקיעה</button>
          <button onClick={() => send(c, 'stop')}>עצירת רצף</button>
        </fieldset>
      ))}
    </Section>
  );
}

function LightSteps({ data, operation, viewOnly, liveUnavailable }: Props) {
  const [size, setSize] = useState(5);
  if (!data?.device) return null;
  const { device, state } = data;
  const groups = (['main', 'ambient'] as const).map(channel => {
    const prefix = channel === 'main' ? '' : 'bg_';
    const actions = (['brightness', 'kelvin'] as const).filter(field =>
      device.commands.includes(prefix + (field === 'brightness' ? 'set_bright' : 'set_ct_abx')),
    );
    if (!actions.length) return null;
    const on = channel === 'main' ? state.main_power && !state.main_night : state.ambient_power;
    return (
      <fieldset key={channel} className="flow-channel" disabled={viewOnly || operation.busy || liveUnavailable || !on}>
        <legend>
          {channel === 'main' ? 'תאורה ראשית' : 'הילה'}
          {!on ? ' · לא פעיל' : ''}
        </legend>
        {actions.flatMap(field =>
          [-size, size].map(delta => (
            <button
              key={field + delta}
              disabled={channel === 'ambient' && field === 'kelvin' && state.ambient_mode !== 2}
              onClick={() =>
                void operation.perform(
                  () => api('/devices/' + device.id + '/step', result, 'POST', { channel, field, delta }),
                  r =>
                    r.status === 'verified' ? 'השינוי אומת במנורה' : 'השינוי לא אומת. בדקו את התאורה לפני ניסיון נוסף',
                  r => r.status !== 'verified',
                )
              }
            >
              {field === 'brightness' ? (delta > 0 ? 'בהיר יותר' : 'עמום יותר') : delta > 0 ? 'קר יותר' : 'חם יותר'}
            </button>
          )),
        )}
      </fieldset>
    );
  });
  return (
    <Section title="שינוי מדורג">
      <label>
        גודל הצעד
        <select value={size} onChange={e => setSize(Number(e.target.value))}>
          <option value={5}>5% · 190K</option>
          <option value={10}>10% · 380K</option>
        </select>
      </label>
      {groups}
      <p>השינוי מתייחס לעוצמה או לגוון הנוכחיים בערוץ דולק. שינוי גוון בהילה זמין באור לבן.</p>
    </Section>
  );
}
