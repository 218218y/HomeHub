import type { ReactNode } from 'react';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { downloadJson, jsonObject } from '../../../shared/ui/react/device-client.ts';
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
  remote: boolean;
  editDisabled: boolean;
  operation: ReturnType<typeof useOperation>;
  mutate: (path: string, method: string, body: unknown, feedback: string) => Promise<unknown>;
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="panel setting" aria-label={title}>
    <h3>{title}</h3>
    {children}
  </section>
);

export function Settings(props: Props) {
  const { data, viewOnly, liveUnavailable, remote, operation } = props;
  const { ask, confirmation } = useConfirmation();
  return (
    <section className="screen">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>הגדרות</h2>
          {remote && <p>שינוי שם, גילוי מנורה, ברירת מחדל בהתקן וגיבוי פתוחים רק בדף התאורה המקומי של מחשב הבית.</p>}
        </div>
      </header>
      <HomeShortcutSettings devices={data?.device ? [{ id: data.device.id, name: data.name }] : []} />
      <div className="settings-grid">
        <LampSettings {...props} />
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
        <Backup {...props} ask={ask} />
        <Section title="האפליקציה המקורית">
          <p>אפשר להפעיל פרופיל באפליקציה המקורית ולשמור את המצב כאן. תזמונים מקוריים מנוהלים באפליקציה שבה נוצרו.</p>
        </Section>
      </div>
      {confirmation}
    </section>
  );
}

function LampSettings({ data, remote, editDisabled, operation, mutate }: Props) {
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
        <button disabled={remote || editDisabled || !data?.device}>שינוי שם</button>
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
        <button disabled={remote || editDisabled}>גילוי מנורה</button>
      </form>
    </Section>
  );
}

type Ask = ReturnType<typeof useConfirmation>['ask'];

function PowerOnDefault({ data, viewOnly, liveUnavailable, remote, operation, ask }: Props & { ask: Ask }) {
  return (
    <button
      disabled={
        viewOnly ||
        liveUnavailable ||
        remote ||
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

function Backup({ data, remote, editDisabled, operation, ask }: Props & { ask: Ask }) {
  return (
    <Section title="גיבוי ואבחון">
      <p>הגיבוי כולל את הפרופילים ואת התזמונים המקומיים.</p>
      <div className="actions">
        <button
          disabled={remote}
          onClick={() =>
            void operation.perform(async () => downloadJson('lighting-backup.json', await api('/backup', jsonObject)))
          }
        >
          ייצוא גיבוי
        </button>
        <label className="button file" data-disabled={remote || editDisabled}>
          ייבוא גיבוי
          <input
            type="file"
            accept=".json,application/json"
            disabled={remote || editDisabled}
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
