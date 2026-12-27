import { useEffect, useState } from 'react';
import { Download, Fan, Radar, Upload } from 'lucide-react';
import { api, decodeDiagnostic, mount, type Device, type Diagnostic, type Display, type Overview } from './api';
import { jsonObject } from '../../../shared/ui/react/device-client';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts';
import { defaultDisplay } from './useOverview';

function DisplayChoices({ display, change }: { display: Display; change: (value: Partial<Display>) => void }) {
  return (
    <>
      <label>
        ערכת נושא
        <select value={display.theme} onChange={e => change({ theme: e.target.value as Display['theme'] })}>
          <option value="system">לפי המערכת</option>
          <option value="light">בהירה</option>
          <option value="dark">כהה</option>
        </select>
      </label>
      <label>
        גודל כרטיסים
        <select value={display.size} onChange={e => change({ size: e.target.value as Display['size'] })}>
          <option value="small">קטן</option>
          <option value="normal">רגיל</option>
          <option value="large">גדול</option>
        </select>
      </label>
      <label>
        סדר מזגנים
        <select value={display.sort} onChange={e => change({ sort: e.target.value as Display['sort'] })}>
          <option value="manual">סידור ידני</option>
          <option value="area">לפי אזור</option>
          <option value="favorite">מועדפים תחילה</option>
        </select>
      </label>
    </>
  );
}

export function Settings({
  data,
  display,
  scan,
  scanning,
  edit,
  fail,
  restore,
  remove,
}: {
  data: Overview;
  display: (value: Partial<Display>) => void;
  scan: (ip?: string) => Promise<void>;
  scanning: boolean;
  edit: (id: string) => void;
  remove: (d: Device) => void;
  fail: (e: unknown) => void;
  restore: (backup: unknown) => void;
}) {
  const [details, setDetails] = useState<Diagnostic | null>(null);
  const [host, setHost] = useState('');
  useEffect(() => {
    if (!mount) void api('/diagnostics', decodeDiagnostic).then(setDetails).catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Read once when the settings open.
  }, []);
  function diagnostics() {
    void api('/diagnostics', jsonObject)
      .then(body => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'climate-diagnostics.json';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      })
      .catch(fail);
  }
  if (mount)
    return (
      <section className="interior">
        <div className="section-heading">
          <div>
            <h1>הגדרות</h1>
            <p>תצוגה וקיצורים באתר</p>
          </div>
        </div>
        <div className="settings-grid">
          <article className="plain-card">
            <h2>תצוגה וסידור</h2>
            <p>הבחירות נשמרות במכשיר הזה בלבד.</p>
            <DisplayChoices display={data.display} change={display} />
          </article>
          <article className="plain-card">
            <h2>ניהול מקומי</h2>
            <p>גילוי והוספת מזגנים, אבחון רשת וגיבויים זמינים בממשק HomeHub המקומי ב־Windows.</p>
            <p role="status">
              {data.health?.running === true
                ? 'שירות בקרת האקלים פעיל'
                : data.health?.running === false
                  ? 'שירות בקרת האקלים מנסה להתאושש'
                  : 'מצב השירות טרם התקבל'}
            </p>
          </article>
        </div>
        <HomeShortcutSettings devices={data.devices} />
      </section>
    );
  return (
    <section className="interior">
      <div className="section-heading">
        <div>
          <h1>הגדרות</h1>
          <p>רשת מקומית, תצוגה וגיבויים</p>
        </div>
      </div>
      <div className="settings-grid">
        <article className="plain-card">
          <h2>רשת וגילוי</h2>
          <label>
            רשת סריקה
            <select value={data.display.network || ''} onChange={e => display({ network: e.target.value || null })}>
              <option value="">כל הרשתות המקומיות</option>
              {details?.networks.map(n => (
                <option key={n.ip} value={n.ip}>
                  {n.name} · {n.ip}
                </option>
              ))}
            </select>
          </label>
          <form
            className="inline-form"
            onSubmit={e => {
              e.preventDefault();
              void scan(host);
            }}
          >
            <label>
              כתובת IP של מזגן
              <input
                required
                dir="ltr"
                placeholder="192.168.1.25"
                value={host}
                onChange={e => setHost(e.target.value)}
              />
            </label>
            <button className="secondary" disabled={scanning}>
              הוספת מזגן
            </button>
          </form>
          <button className="secondary" onClick={() => void scan()} disabled={scanning}>
            <Radar size={17} />
            גילוי אוטומטי
          </button>
        </article>
        <article className="plain-card">
          <h2>תצוגה וסידור</h2>
          <DisplayChoices display={data.display} change={display} />
          <button className="secondary" onClick={() => display({ ...defaultDisplay, network: data.display.network })}>
            איפוס העדפות תצוגה
          </button>
        </article>
        <article className="plain-card">
          <h2>שירות מקומי וגיבוי</h2>
          <p>{details ? `גרסה ${details.version} · שעון ישראל` : 'טוען פרטי שירות…'}</p>
          <div className="row-actions">
            <button className="secondary" onClick={diagnostics}>
              <Download size={17} />
              דוח אבחון
            </button>
            <a className="secondary" href={mount + '/api/backup'}>
              <Download size={17} />
              ייצוא גיבוי
            </a>
            <label className="secondary upload">
              <Upload size={17} />
              ייבוא גיבוי
              <input
                type="file"
                accept="application/json,.json"
                onChange={async e => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  try {
                    restore(JSON.parse(await file.text()));
                  } catch {
                    fail(new Error('קובץ הגיבוי אינו תקין'));
                  }
                }}
              />
            </label>
          </div>
        </article>
      </div>
      <HomeShortcutSettings devices={data.devices} />
      <h2 className="history-heading">התקנים</h2>
      <div className="schedule-rows">
        {data.devices.map(d => (
          <article key={d.id} className="schedule-row">
            <Fan size={24} />
            <div className="schedule-copy">
              <strong>{d.name}</strong>
              <p>
                <bdi>
                  {d.ip || 'ממתין לזיהוי'} · GREE V{d.version} · {d.firmware || '—'}
                </bdi>
              </p>
              <small>
                {d.online ? 'מחובר' : 'לא זמין'} · {d.capabilities.length} פקדים מזוהים
              </small>
            </div>
            <button className="secondary" onClick={() => edit(d.id)}>
              פרטים
            </button>
            <button className="secondary" onClick={() => remove(d)}>
              הסרה
            </button>
          </article>
        ))}
      </div>
    </section>
  );
}
