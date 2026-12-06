export function ArchiveRail() {
  return <section className="archive-day-rail" aria-label="ציר זמן יומי" hidden>
    <div className="day-rail-header">
      <div className="day-rail-dates" role="group" aria-label="ימי הקלטה"></div>
      <time className="day-rail-clock" dir="ltr" aria-label="שעת צפייה"></time>
      <div className="recording-controls" role="group" aria-label="פקדי ניגון" hidden>
        <button className="icon-button recording-play" type="button" aria-label="נגן"><svg aria-hidden="true"><use href="/assets/icons.svg#play" /></svg></button>
        <div className="recording-side-controls">
          <button className="icon-button action-record recording-capture" type="button" aria-label="הקלט צפייה מהארכיון" aria-pressed="false" hidden><span className="record-glyph" aria-hidden="true" /></button>
          <button className="icon-button recording-speed" type="button" dir="ltr" title="מהירות צפייה מבוקשת">1×</button>
          <div className="recording-speed-menu" popover="auto" role="group" aria-label="מהירויות צפייה" dir="ltr">
            {[0.5, 1, 4, 16].map(rate => <button key={rate} type="button" value={rate} aria-pressed={rate === 1}>{rate}×</button>)}
          </div>
          <button className="icon-button recording-audio" type="button" aria-label="הפעל שמע" aria-pressed="false"><svg aria-hidden="true"><use href="/assets/icons.svg#mute" /></svg></button>
        </div>
        <input type="range" className="recording-volume" min="0" max="100" defaultValue="100" aria-label="עוצמת השמע בהקלטה" hidden />
      </div>
    </div>
    <div className="day-rail-navigation" dir="ltr">
      <button className="icon-button day-rail-person-step day-rail-person-previous" type="button" aria-label="אירוע האדם הקודם" title="אירוע האדם הקודם" hidden disabled><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-left" /></svg></button>
      <div className="day-rail-track">
        <div className="day-rail-spans" aria-hidden="true"></div>
        <div className="day-rail-ticks" aria-hidden="true"></div>
        <div className="day-rail-marker" aria-hidden="true"></div>
        <input type="range" min="0" max="1" step="1" aria-label="שעה בציר ההקלטות" title="גלגלת או צביטה לזום · גרירה לניווט · מקלדת: חצים, + ו־−" />
      </div>
      <button className="icon-button day-rail-person-step day-rail-person-next" type="button" aria-label="אירוע האדם הבא" title="אירוע האדם הבא" hidden disabled><svg aria-hidden="true"><use href="/assets/icons.svg#chevron-right" /></svg></button>
    </div>
    <details className="archive-person-events" hidden>
      <summary>אירועי אדם ותנועה</summary>
      <p className="archive-events-notice" role="status">אפשר לבדוק סימוני אירועים מ־Xiaomi מול ההקלטות בכרטיס.</p>
      <ul className="archive-person-list" />
    </details>
  </section>;
}

export function ArchiveSurface({ review = false, embedded = false }: { review?: boolean, embedded?: boolean }) {
  return <div className="archive-screen" data-no-reorder hidden={embedded}>
    <div className="archive-placeholder"><svg aria-hidden="true"><use href={review ? "/assets/icons.svg#sd-card" : "/assets/icons.svg#play"} /></svg><p>{review ? "בחרו תאריך ושעה לצפייה" : "בחרו הקלטה כדי לצפות בה"}</p></div>
    <video playsInline muted preload="none" hidden></video>
    <div className="live-recording archive-capture-status" hidden>
      <span className="live-recording-status" role="status" />
      <output className="live-recording-time" aria-live="off" dir="ltr" />
      <button className="button" type="button" hidden>הורד קובץ</button>
    </div>
    {!embedded && <ArchiveTimePreview />}
    {!embedded && <button className="tile-button archive-fullscreen" type="button" aria-label="מסך מלא" title="מסך מלא"><svg aria-hidden="true"><use href="/assets/icons.svg#expand-diagonal" /></svg></button>}
  </div>;
}

function ExportStrip() {
  return <section className="archive-export" aria-label="קטע להורדה" hidden>
    <div className="archive-export-header">
      <strong>קטע להורדה</strong>
      <time className="archive-export-stamp"></time>
    </div>
    <div className="archive-export-actions">
      <button type="button" className="button archive-clip-play">נגן קטע</button>
      <div className="recording-progress" dir="ltr">
        <time className="recording-elapsed">0:00</time>
        <input type="range" min="0" max="0" step="0.1" aria-label="מיקום בקטע להורדה" />
        <time className="recording-total">0:00</time>
      </div>
      <button type="button" className="button archive-download" aria-label="הורדת קטע" title="הורדת קטע"><svg aria-hidden="true"><use href="/assets/icons.svg#download" /></svg><span>הורדת קטע</span></button>
    </div>
    <button type="button" className="button archive-clip-continue" hidden>המשך ברצף</button>
    <div className="archive-export-confirm" hidden>
      <p>הכנת ההורדה דורשת השהיית הצפייה בכרטיס.</p>
      <button type="button" className="button archive-export-prepare">השהה והכן הורדה</button>
      <button type="button" className="button archive-export-cancel">המשך לצפות</button>
    </div>
  </section>;
}

export function ArchiveTimePreview() {
  return <output className="archive-time-preview" dir="ltr" aria-hidden="true" hidden></output>;
}

export function ArchiveOverlay({ embedded = false }: { embedded?: boolean }) {
  return <><div className="archive-overlay">
    {embedded && <div className="camera-archive-actions">
      <span className="camera-archive-mode" role="status">חי</span>
      <button type="button" className="button camera-archive-return" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#camera" /></svg>חזרה לשידור חי</button>
      <button type="button" className="button camera-archive-load" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#refresh" /></svg><span>טען הקלטות</span></button>
      <button type="button" className="button camera-archive-browse" hidden>רשימת קטעים</button>
      <details className="camera-archive-calendar" hidden>
        <summary className="icon-button" aria-label="בחירת יום אחר" title="בחירת יום אחר"><svg aria-hidden="true"><use href="/assets/icons.svg#calendar" /></svg></summary>
        <label>יום הקלטה <input className="camera-archive-date" type="date" /></label>
      </details>
      <time className="camera-archive-live-clock" aria-label="שעת השידור החי" dir="ltr" hidden></time>
      <span className="camera-archive-catalog-info"></span>
    </div>}
    <ArchiveRail />
    {!embedded && <ExportStrip />}
    <div className="archive-media-bar">
      <p className="archive-player-status" role="status"></p>
      {!embedded && <p className="archive-download-status" role="status"></p>}
    </div>
    {!embedded && <details className="archive-native-option" hidden>
      <summary>נגן מקומי של VLC · ניסיוני</summary>
      <label>קוד צימוד <input className="archive-native-pair" type="password" autoComplete="off" spellCheck={false} dir="ltr" /></label>
      <button type="button" className="button archive-native-open">פתח ב־VLC מקומי</button>
      <button type="button" className="button archive-native-return" hidden>חזור לנגן הדפדפן</button>
      <button type="button" className="button archive-native-recover" hidden>נסה בדפדפן ליד נקודת העצירה</button>
      <p className="archive-native-status" role="status">יש להפעיל במחשב את רכיב VLC של HomeHub ולהדביק ממנו את קוד הצימוד.</p>
    </details>}
    <p className="archive-navigation-status" role="status"></p>
    <button type="button" className="button archive-gap-next" hidden>המשך להקלטה הבאה</button>
  </div>
  {!embedded && <button type="button" className="archive-timeline-trigger" aria-label="ציר הקלטות" aria-expanded="false" hidden />}</>;
}

export function ArchivePlayer({ review = false }: { review?: boolean }) {
  return <><ArchiveSurface review={review} /><ArchiveOverlay /></>;
}
