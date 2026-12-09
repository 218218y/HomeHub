import { ArchiveOverlay, ArchivePlayer, ArchiveSurface, ArchiveTimePreview } from './archive-player.tsx';
import { ThemeSlot } from './theme.tsx';

export function LiveWorkspace() {
  return <>
  <header className="sitebar">
    <div className="sitebar-inner">
      <a className="brand-mark" href="/" aria-label="דף הבית" title="דף הבית">
        <svg aria-hidden="true"><use href="/assets/icons.svg#home" /></svg>
      </a>
      <div className="toolbar" role="group" aria-label="בקרי מצלמות">
        <a className="button" id="open-recordings" href="/cameras/recordings/" aria-label="הקלטות" title="הקלטות"><svg aria-hidden="true"><use href="/assets/icons.svg#sd-card" /></svg><span>הקלטות</span></a>
        <button type="button" className="button primary" id="start-all" aria-label="נגן הכול" title="הפעל את כל הערוצים הזמינים" disabled>
          <svg aria-hidden="true"><use href="/assets/icons.svg#play" /></svg><span>נגן הכול</span>
        </button>
        <button type="button" className="button" id="stop-all" aria-label="עצור הכול" title="עצור הכול" disabled>
          <svg aria-hidden="true"><use href="/assets/icons.svg#stop" /></svg><span>עצור הכול</span>
        </button>
        <span className="toolbar-divider" aria-hidden="true"></span>
        <label className="layout-select" title="מספר מצלמות בשורה">
          <svg aria-hidden="true"><use href="/assets/icons.svg#grid" /></svg>
          <select id="columns" aria-label="מצלמות בשורה">
            <option value="auto">אוטומטי</option>
            <option value="1">עמודה אחת</option>
            <option value="2">2 עמודות</option>
            <option value="3">3 עמודות</option>
            <option value="4">4 עמודות</option>
          </select>
        </label>
        <button type="button" className="icon-button toolbar-icon" id="refresh" aria-label="רענון רשימת מצלמות" title="רענון רשימת מצלמות">
          <svg aria-hidden="true"><use href="/assets/icons.svg#refresh" /></svg>
        </button>
        <details className="view-settings">
          <summary className="icon-button toolbar-icon" aria-label="הגדרות תצוגה" title="הגדרות תצוגה">
            <svg aria-hidden="true"><use href="/assets/icons.svg#settings" /></svg>
          </summary>
          <div className="view-options">
            <details id="home-shortcut-settings" className="shortcut-settings" hidden><summary><span className="shortcut-setting-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><path d="M17.5 14v7M14 17.5h7"/></svg></span><span className="shortcut-setting-copy"><strong>קיצורים במסך הבית</strong><small>גישה מהירה למצלמות שבחרתם</small></span><span id="home-shortcut-count" className="shortcut-setting-count">0/12</span></summary>
              <small>בחרו מצלמות לצפייה מהירה (עד 12).</small><div id="home-shortcut-choices" className="shortcut-choices" />
              <p id="home-shortcut-error" role="alert" hidden>לא ניתן לשמור את הקיצור.</p>
            </details>
            <label htmlFor="live-engine">מנוע צפייה חיה</label>
            <select id="live-engine">
              <option value="go2rtc">go2rtc – צפייה מהירה</option>
              <option value="xiaomi">Xiaomi – צפייה ושליטה</option>
            </select>
            <section className="quality-setting" aria-labelledby="default-live-quality-heading">
              <div className="quality-setting-heading">
                <span className="quality-setting-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="3"/><path d="M8 21h8M9 17v4m6-4v4M7 12l3-3 3 3 4-4"/></svg></span>
                <div><strong id="default-live-quality-heading">איכות וידאו לכל המצלמות</strong><small>ברירת מחדל לצפייה חיה</small></div>
              </div>
              <div id="default-live-quality" className="quality-segments" role="group" aria-labelledby="default-live-quality-heading" aria-describedby="default-live-quality-note">
                <button type="button" value="auto" aria-pressed="true"><span dir="ltr">Auto</span><small>אוטומטית</small></button>
                <button type="button" value="high" aria-pressed="false"><span dir="ltr">High</span><small>גבוהה</small></button>
                <button type="button" value="low" aria-pressed="false"><span dir="ltr">Low</span><small>חסכונית</small></button>
              </div>
              <small id="default-live-quality-note">לחיצה מחילה את הבחירה על כל המצלמות, גם אם נבחרה להן איכות אחרת. במצלמות Xiaomi נתמכות, האיכות תוחל בחיבור הבא ללא הפסקת שידור.</small>
              <output id="default-live-quality-status" role="status" />
            </section>
            <SettingSwitch inputId="live-dual-view" title="צפייה בשתי עדשות C500os דרך Xiaomi" detail="שידור מקביל במצלמות נתמכות" />
            <label htmlFor="stream-policy">שידורים ברקע</label>
            <select id="stream-policy">
              <option value="keep">שמירה על שידורים פתוחים</option>
              <option value="balanced">שמירה בהגדלה, חיסכון בהקלטות</option>
              <option value="economy">חיסכון במיקוד ואחרי דקה ברקע</option>
            </select>
            <SettingSwitch inputId="audio-by-default" title="שמע פעיל כברירת מחדל" detail="בכל מצלמה בצפייה חיה ובהקלטות" defaultChecked />
            <label htmlFor="live-volume">עוצמת שמע חי</label>
            <input id="live-volume" type="range" min="0" max="100" defaultValue="100" />
            <SettingSwitch inputId="resume-selection" title="הפעל את המצלמות שבחרתי בפתיחה הבאה" detail="זכור את בחירת המצלמות" />
            <SettingSwitch inputId="group-rooms" title="קבץ מצלמות לפי חדר" detail="סדר את התצוגה לפי חדרים" />
            <button type="button" className="button" id="reorder" aria-pressed="false">עריכת שמות וסדר מצלמות</button>
            <button type="button" className="button" id="reset-layout">איפוס פריסה</button>
            <label htmlFor="saved-layouts">פריסות שמורות</label>
            <select id="saved-layouts">
              <option value="">בחרו פריסה</option>
            </select>
            <button type="button" className="button" id="delete-layout" disabled>מחק פריסה שמורה</button>
            <form id="save-layout" className="save-layout">
              <input type="text" maxLength={32} id="layout-name" aria-label="שם לפריסה" placeholder="שם לפריסה חדשה" required />
              <button type="submit" className="button">שמור</button>
            </form>
            <button type="button" className="button" id="check-service">בדיקת שירותים</button>
            <button type="button" className="button" id="xiaomi-account-open" aria-haspopup="dialog" hidden>חשבון Xiaomi</button>
            <output id="service-status" role="status" hidden></output>
            <a className="button" id="save-service-report" href="/health" download="camera-hub-health.json" hidden>הורדת דוח אבחון</a>
            <button type="button" className="button" id="save-playback-report">הורדת מדדי צפייה חיה</button>
            <label htmlFor="talk-probe-mode">מעבדת שמע – לשיחה הבאה בלבד</label>
            <select id="talk-probe-mode" aria-describedby="talk-probe-note">
              <option value="off">כבוי (רגיל)</option>
              <option value="20">בדיקת שמע גולמי – 20ms</option>
              <option value="40">ניסוי השוואה – 40ms</option>
            </select>
            <small id="talk-probe-note">לצורך בדיקה בהסכמת המשתתפים בלבד: עד 10 שניות קול משני הכיוונים בזיכרון. סיימו את השיחה והורידו בתוך שתי דקות, או שהדגימה תימחק. לא נכלל בדוח הצפייה הרגיל.</small>
            <button type="button" className="button" id="save-talk-probe" disabled>הורדת דגימת מעבדת שמע</button>
            <SettingSwitch inputId="record-source-audio" title="כלול את שמע המצלמה בהקלטת וידאו" detail="משפיע על הקובץ הנשמר, לא על השמע בצפייה" defaultChecked id="record-source-audio-setting" hidden />
          </div>
        </details>
        <ThemeSlot />
      </div>
    </div>
  </header>
  <main className="cameras-main">
    <div id="reorder-hint" className="workspace-note" hidden>לחצו על שם כדי לערוך אותו. לחצו לחיצה ארוכה על תמונת המצלמה, גררו ושחררו מעל החלונית המסומנת, או שנו את הסדר בעזרת החצים.</div>
    <div id="focus-bar" className="focus-bar" hidden>
      <button type="button" className="button" id="leave-focus">
        <svg aria-hidden="true"><use href="/assets/icons.svg#grid" /></svg>חזרה לכל המצלמות
      </button>
      <button type="button" className="icon-button" id="focus-previous" aria-label="מצלמה קודמת" title="מצלמה קודמת">‹</button>
      <button type="button" className="icon-button" id="focus-next" aria-label="מצלמה הבאה" title="מצלמה הבאה">›</button>
      <button type="button" className="button" id="retry-direct" hidden>חבר שליטה בכיוון</button>
    </div>
    <section className="camera-grid" id="camera-grid" aria-label="תצוגת מצלמות" data-columns="auto"></section>
    <div className="empty-state" id="empty">
      <span className="empty-icon"><svg aria-hidden="true"><use href="/assets/icons.svg#camera" /></svg></span>
      <h2 id="empty-title">מכין את תצוגת המצלמות</h2>
      <p id="empty-detail"></p>
      <button type="button" className="button" id="try-again" hidden>נסה שוב</button>
    </div>
    <p className="sr-only" id="layout-announcement" aria-live="polite"></p>
  </main>
  <aside id="catalog-status" className="operation-toast-slot" aria-label="הודעות מצלמות"></aside>
  <template id="catalog-notice-template">
    <div className="operation-toast" data-kind="warning">
      <div className="toast-content" role="alert" aria-atomic="true">
        <span className="toast-icon" aria-hidden="true">!</span>
        <span className="toast-copy"></span>
      </div>
      <button type="button" aria-label="אישור הודעה">אישור</button>
    </div>
  </template>
  <dialog className="camera-edit" id="xiaomi-account" aria-labelledby="xiaomi-account-heading">
    <h2 id="xiaomi-account-heading">חשבון Xiaomi</h2>
    <p id="xiaomi-account-status" role="status"></p>
    <div className="camera-account-actions">
      <button type="button" className="button" id="xiaomi-account-preview">בדיקת החשבון שהוגדר ל־Camera</button>
      <button type="button" className="button" id="xiaomi-account-import" hidden>ייבוא מוגן של החשבון</button>
      <button type="button" className="button" id="xiaomi-account-refresh" hidden>רענון החשבון שנבחר</button>
      <button type="button" className="button" id="xiaomi-signin-open">כניסה לחשבון או אימות מחדש</button>
    </div>
    <form id="xiaomi-saved-accounts" hidden>
      <label>חשבון שמור ב־HomeHub<select name="account" required /></label>
      <p id="xiaomi-saved-status" role="status"></p>
      <button type="submit" className="button" id="xiaomi-account-remove">נתק חשבון שמור</button>
    </form>
    <form id="xiaomi-signin" hidden>
      <label>אזור בחשבון
        <select name="region" defaultValue="de">
          <option value="de">אירופה</option><option value="cn">סין</option><option value="sg">סינגפור</option>
          <option value="i2">הודו</option><option value="ru">רוסיה</option><option value="us">ארצות הברית</option>
        </select>
      </label>
      <label>משתמש Xiaomi <input name="username" autoComplete="username" maxLength={254} required /></label>
      <label>סיסמה <input name="password" type="password" autoComplete="current-password" maxLength={256} required /></label>
      <button type="submit" className="button">התחבר</button>
    </form>
    <form id="xiaomi-confirm" hidden>
      <img id="xiaomi-captcha" alt="תמונת אימות של Xiaomi" hidden />
      <label>קוד האימות <input name="code" autoComplete="one-time-code" maxLength={16} required /></label>
      <button type="submit" className="button">אמת</button>
    </form>
    <form method="dialog"><button type="submit" className="button">סגור</button></form>
  </dialog>
  <dialog className="camera-edit" id="camera-edit" aria-labelledby="edit-camera-heading">
    <form id="camera-edit-form">
      <h2 id="edit-camera-heading">שם וחדר</h2>
      <label>שם המצלמה<input id="camera-alias" maxLength={80} dir="auto" /></label>
      <label>חדר<input id="camera-room" maxLength={80} dir="auto" list="camera-rooms" placeholder="למשל סלון" /></label>
      <datalist id="camera-rooms"></datalist>
      <p id="camera-edit-status" role="status"></p>
      <div className="camera-edit-actions">
        <button className="button primary" type="submit">שמירה</button>
        <button className="button" id="cancel-camera-edit" type="button">ביטול</button>
      </div>
    </form>
  </dialog>
  <dialog className="camera-edit" id="camera-power-confirm" aria-labelledby="camera-power-heading" aria-describedby="camera-power-message">
    <form method="dialog">
      <h2 id="camera-power-heading">שינוי מצב המצלמה</h2>
      <p id="camera-power-message" />
      <div className="camera-edit-actions">
        <button type="submit" className="button primary" value="confirm">אישור</button>
        <button type="submit" className="button" value="cancel">ביטול</button>
      </div>
    </form>
  </dialog>
  <dialog className="archive-dialog" id="camera-archive" aria-labelledby="archive-title">
    <header className="archive-header">
      <span className="archive-icon"><svg aria-hidden="true"><use href="/assets/icons.svg#sd-card" /></svg></span>
      <div className="archive-heading">
        <h2 id="archive-title">הקלטות מכרטיס הזיכרון</h2>
        <p id="archive-camera" dir="auto"></p>
      </div>
      <button type="button" className="icon-button archive-close" aria-label="סגירת הקלטות"><svg aria-hidden="true"><use href="/assets/icons.svg#close" /></svg></button>
    </header>
    <div className="archive-body">
      <section className="archive-playback" aria-label="נגן הקלטות">
        <ArchivePlayer />
      </section>
      <section className="archive-picker" aria-label="בחירת הקלטה">
        <div className="archive-filters">
          <div className="archive-date-controls">
            <button type="button" className="icon-button archive-older" title="יום הקלטה קודם" aria-label="יום הקלטה קודם" disabled><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-right" /></svg></button>
            <button type="button" className="button archive-date" aria-controls="archive-calendar" aria-expanded="false" disabled><svg aria-hidden="true"><use href="/assets/icons.svg#calendar" /></svg><span>תאריך</span></button>
            <button type="button" className="icon-button archive-newer" title="יום הקלטה הבא" aria-label="יום הקלטה הבא" disabled><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-left" /></svg></button>
          </div>
          <button type="button" className="icon-button archive-refresh" aria-label="רענון הקלטות" title="רענון הקלטות"><svg aria-hidden="true"><use href="/assets/icons.svg#refresh" /></svg></button>
        </div>
        <div id="archive-calendar" className="archive-calendar" hidden>
          <div className="calendar-nav">
            <button type="button" className="icon-button calendar-older" aria-label="חודש קודם"><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-right" /></svg></button>
            <strong className="calendar-month" aria-live="polite"></strong>
            <button type="button" className="icon-button calendar-newer" aria-label="חודש הבא"><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-left" /></svg></button>
          </div>
          <div className="calendar-week" aria-hidden="true"><span>א׳</span><span>ב׳</span><span>ג׳</span><span>ד׳</span><span>ה׳</span><span>ו׳</span><span>ש׳</span></div>
          <div className="calendar-days" role="group" aria-label="בחירת יום הקלטה"></div>
        </div>
        <div className="archive-time" hidden>
          <div className="archive-time-header"><h3>שעת הקלטה</h3><button type="button" className="button archive-events" aria-pressed="false"><svg aria-hidden="true"><use href="/assets/icons.svg#event" /></svg>אירועים בלבד</button></div>
          <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות"></div>
        </div>
        <div className="archive-list-heading" hidden><h3>הקלטות</h3><span className="archive-hour" dir="ltr"></span></div>
        <div className="archive-event-nav" role="group" aria-label="דילוג בין אירועים" hidden>
          <button type="button" className="button archive-event-older"><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-right" /></svg>אירוע קודם</button>
          <button type="button" className="button archive-event-newer">אירוע הבא<svg aria-hidden="true"><use href="/assets/icons.svg#chevron-left" /></svg></button>
        </div>
        <p className="archive-status" role="status"></p>
        <ul className="archive-list" aria-label="הקלטות בשעה שנבחרה"></ul>
      </section>
    </div>
  </dialog>
  <template id="camera-archive-template">
    <ArchiveSurface embedded />
    <ArchiveTimePreview />
    <ArchiveOverlay embedded />
  </template>
  <template id="camera-template">
    <article className="camera-card">
      <button type="button" className="archive-timeline-trigger" aria-label="ציר הקלטות" aria-expanded="false" hidden />
      <div className="tile-screen">
        <div className="video-layer"></div>
        <h2 className="tile-name"><button type="button" data-action="edit" aria-haspopup="dialog" dir="auto" /></h2>
        <div className="tile-quality" data-no-reorder hidden>
          <button type="button" className="tile-quality-choice" aria-label="איכות וידאו" aria-expanded="false" hidden>Auto</button>
          <output className="tile-resolution" dir="ltr" aria-label="רזולוציית הווידאו המדווחת" hidden />
          <div className="tile-quality-menu" popover="auto" role="group" aria-label="בחירת איכות וידאו">
            <strong>איכות וידאו</strong>
            <button type="button" value="auto" aria-pressed="true"><span className="quality-label">אוטומטית</span><span className="quality-code" dir="ltr">Auto</span></button>
            <button type="button" value="high" aria-pressed="false"><span className="quality-label">איכות גבוהה</span><span className="quality-code" dir="ltr">High</span></button>
            <button type="button" value="low" aria-pressed="false"><span className="quality-label">חסכונית</span><span className="quality-code" dir="ltr">Low</span></button>
            <div className="quality-details"><span hidden>רזולוציה בפועל <output className="tile-quality-resolution" dir="ltr" /></span><small className="tile-quality-connection" /></div>
          </div>
        </div>
        <div className="tile-corners tile-controls" role="group" aria-label="גודל תצוגה">
          <button type="button" className="tile-button action-fullscreen" data-action="fullscreen"><svg aria-hidden="true"><use href="/assets/icons.svg#expand-diagonal" /></svg></button>
          <button type="button" className="tile-button action-size" data-action="size"><svg aria-hidden="true"><use href="/assets/icons.svg#widen" /></svg></button>
          <button type="button" className="tile-button action-power" data-action="power" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#power" /></svg></button>
        </div>
        <div className="order-actions" role="group" aria-label="סידור מצלמה">
          <button type="button" className="tile-button" data-action="previous"><svg aria-hidden="true"><use href="/assets/icons.svg#up" /></svg></button>
          <button type="button" className="tile-button" data-action="next"><svg aria-hidden="true"><use href="/assets/icons.svg#down" /></svg></button>
        </div>
        <div className="tile-stack tile-controls" role="group" aria-label="הקלטות ושמע">
          <button type="button" className="tile-button action-record" data-action="record" aria-label="הקלט שידור חי" aria-pressed="false" hidden><span className="record-glyph" aria-hidden="true" /></button>
          <button type="button" className="tile-button action-talk" data-action="talk" aria-label="פתח דיבור דו־צדדי" aria-pressed="false" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#microphone" /></svg></button>
          <button type="button" className="tile-button action-sound" data-action="sound"><svg aria-hidden="true"><use href="/assets/icons.svg#mute" /></svg></button>
        </div>
        <div className="live-recording" hidden>
          <span className="live-recording-status" role="status" />
          <output className="live-recording-time" aria-live="off" dir="ltr" />
          <button className="button" type="button" hidden>הורד קובץ</button>
        </div>
        <div className="tile-screen-status"><span className="status-text" role="status"></span><span className="engine-label" dir="auto"></span></div>
        <p className="talk-status" role="status" hidden></p>
        <button type="button" className="tile-button tile-controls open-camera" data-action="focus"><svg aria-hidden="true"><use href="/assets/icons.svg#focus" /></svg></button>
        <div className="playback">
          <button type="button" className="tile-button play-control" data-action="play"><svg aria-hidden="true"><use href="/assets/icons.svg#play" /></svg></button>
        </div>
        <div className="tile-recovery">
          <button type="button" className="tile-button" data-action="retry" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#refresh" /></svg></button>
          <button type="button" className="button group-engine-action" data-action="groupEngine" hidden />
        </div>
        <div role="group" aria-label="כיוון המצלמה" className="ptz-controls tile-controls" data-no-reorder hidden>
          <div className="ptz-arrows" dir="ltr">
            <button className="icon-button" type="button" data-direction="up" aria-label="הזזה למעלה" title="הזזה למעלה"><svg aria-hidden="true"><use href="/assets/icons.svg#up" /></svg></button>
            <button className="icon-button" type="button" data-direction="left" aria-label="הזזה שמאלה" title="הזזה שמאלה"><svg aria-hidden="true"><use href="/assets/icons.svg#arrow" /></svg></button>
            <button className="icon-button" type="button" data-direction="right" aria-label="הזזה ימינה" title="הזזה ימינה"><svg aria-hidden="true"><use href="/assets/icons.svg#right" /></svg></button>
            <button className="icon-button" type="button" data-direction="down" aria-label="הזזה למטה" title="הזזה למטה"><svg aria-hidden="true"><use href="/assets/icons.svg#down" /></svg></button>
          </div>
          <span className="ptz-status" role="status"></span>
        </div>
      </div>
    </article>
  </template>
  </>;
}

function SettingSwitch({ inputId, title, detail, defaultChecked, id, hidden }: {
  inputId: string; title: string; detail: string; defaultChecked?: boolean; id?: string; hidden?: boolean;
}) {
  return <label className="setting-switch" id={id} hidden={hidden}>
    <span className="setting-switch-copy"><strong>{title}</strong><small id={inputId + '-detail'}>{detail}</small></span>
    <input id={inputId} type="checkbox" role="switch" aria-label={title} aria-describedby={inputId + '-detail'} defaultChecked={defaultChecked} />
  </label>;
}
