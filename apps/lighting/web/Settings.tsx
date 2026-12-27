import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { downloadJson, jsonObject } from '../../../shared/ui/react/device-client.ts';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import { api, result } from './contracts.ts';
import type { Overview } from './contracts.ts';
import { NativeTimer } from './NativeTimer.tsx';
import { describe } from './usePreview.ts';

export function Settings({
  data,
  viewOnly,
  liveUnavailable,
  readonly,
  editDisabled,
  operation,
  mutate,
}: {
  data: Overview | undefined;
  viewOnly: boolean;
  liveUnavailable: boolean;
  readonly: boolean;
  editDisabled: boolean;
  operation: ReturnType<typeof useOperation>;
  mutate: (path: string, method: string, body: unknown, feedback: string) => Promise<unknown>;
}) {
  const { ask, confirmation } = useConfirmation();
  return (
    <section className="panel">
      <h2>הגדרות</h2>
      <HomeShortcutSettings devices={data?.device ? [{ id: data.device.id, name: data.name }] : []} />
      <p>
        {data?.device
          ? [data.device.model, 'קושחה ' + data.device.firmware, data.device.ip].join(' · ')
          : 'ממתין לזיהוי המנורה'}
      </p>
      <form
        className="inline"
        onSubmit={e => {
          e.preventDefault();
          if (data?.device)
            void mutate(
              '/devices/' + data.device.id + '/name',
              'PATCH',
              { name: new FormData(e.currentTarget).get('name') },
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
        className="inline"
        onSubmit={e => {
          e.preventDefault();
          const address = String(new FormData(e.currentTarget).get('address') ?? '').trim();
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
      <div className="split-buttons">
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
        <button
          disabled={readonly}
          onClick={() =>
            void operation.perform(async () => downloadJson('lighting-backup.json', await api('/backup', jsonObject)))
          }
        >
          ייצוא גיבוי
        </button>
        <label>
          ייבוא גיבוי{' '}
          <input
            type="file"
            accept=".json,application/json"
            disabled={editDisabled}
            onChange={async e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file || !(await ask('להחליף פרופילים ותזמונים מקומיים בנתוני הגיבוי?'))) return;
              void operation.perform(async () => {
                if (file.size > 256 * 1024) throw new Error('קובץ הגיבוי גדול מדי');
                await api('/backup', jsonObject, 'POST', JSON.parse(await file.text()));
              }, 'הגיבוי שוחזר');
            }}
          />
        </label>
      </div>
      <details>
        <summary>טיימר בהתקן וברירת מחדל</summary>
        {data?.device && (
          <NativeTimer
            key={data.device.id}
            id={data.device.id}
            writable={!viewOnly}
            enabled={!liveUnavailable && data.device.commands.includes('cron_get')}
            operation={operation}
          />
        )}
        <button
          disabled={
            viewOnly ||
            liveUnavailable ||
            readonly ||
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
      </details>
      <details>
        <summary>פרופילים ותזמונים מהאפליקציה המקורית</summary>
        <p>אפשר להפעיל פרופיל באפליקציה המקורית ולשמור את המצב כאן. תזמונים מקוריים מנוהלים באפליקציה שבה נוצרו.</p>
      </details>
      {confirmation}
    </section>
  );
}
