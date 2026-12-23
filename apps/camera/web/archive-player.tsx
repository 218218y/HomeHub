import { CameraIcon } from './page-assets.tsx';

function TimelineDates({ compact }: { compact: boolean }) {
  return <div data-timeline-dates={compact ? 'compact' : 'buttons'} />;
}

function EventPanel({ compact = false }: { compact?: boolean }) {
  return (
    <details className="archive-person-events" data-archive-popover="" hidden>
      <summary aria-label="אירועי אדם ותנועה" title="אירועי אדם ותנועה">
        {compact ? <CameraIcon name="event" /> : 'אירועי אדם ותנועה'}
      </summary>
      <div className="archive-event-content" popover="manual">
        <p className="archive-events-notice" role="status">
          אפשר לבדוק סימוני אירועים מ־Xiaomi מול ההקלטות בכרטיס.
        </p>
        <ul className="archive-person-list" />
      </div>
    </details>
  );
}

export function ArchiveRail({ embedded = false, review = false }: { embedded?: boolean; review?: boolean }) {
  return (
    <section className="archive-day-rail" aria-label="ציר זמן יומי" hidden>
      <div className="day-rail-header">
        {!embedded && <TimelineDates compact={review} />}
        <div className="recording-controls" role="group" aria-label="פקדי ניגון" hidden>
          <button className="icon-button recording-play" type="button" aria-label="נגן">
            <CameraIcon name="play" />
          </button>
          <div className="recording-side-controls">
            <button
              className="icon-button action-record recording-capture"
              type="button"
              aria-label="הקלט צפייה מהארכיון"
              aria-pressed="false"
              hidden
            >
              <span className="record-glyph" aria-hidden="true" />
            </button>
            <button className="icon-button recording-speed" type="button" dir="ltr" title="מהירות צפייה מבוקשת">
              1×
            </button>
            <div className="recording-speed-menu" popover="auto" role="group" aria-label="מהירויות צפייה" dir="ltr">
              {[0.5, 1, 4, 16].map(rate => (
                <button key={rate} type="button" value={rate} aria-pressed={rate === 1}>
                  {rate}×
                </button>
              ))}
            </div>
            <button className="icon-button recording-audio" type="button" aria-label="הפעל שמע" aria-pressed="false">
              <CameraIcon name="mute" />
            </button>
          </div>
          <input
            type="range"
            className="recording-volume"
            min="0"
            max="100"
            defaultValue="100"
            aria-label="עוצמת השמע בהקלטה"
            hidden
          />
        </div>
        {review && <EventPanel compact />}
      </div>
      <div data-timeline-view="" />
      {!embedded && !review && <EventPanel />}
    </section>
  );
}

export function ArchiveSurface({ review = false, embedded = false }: { review?: boolean; embedded?: boolean }) {
  return (
    <div className="archive-screen" data-no-reorder hidden={embedded}>
      <div className="archive-placeholder">
        <CameraIcon name={review ? 'sd-card' : 'play'} />
        <p>{review ? 'בחרו תאריך ושעה לצפייה' : 'בחרו הקלטה כדי לצפות בה'}</p>
      </div>
      <video playsInline muted preload="none" hidden></video>
      <div className="live-recording archive-capture-status" hidden>
        <span className="live-recording-status" role="status" />
        <output className="live-recording-time" aria-live="off" dir="ltr" />
        <button className="button" type="button" hidden>
          הורד קובץ
        </button>
      </div>
      {!embedded && <ArchiveTimePreview />}
      {!embedded && (
        <button className="tile-button archive-fullscreen" type="button" aria-label="מסך מלא" title="מסך מלא">
          <CameraIcon name="expand-diagonal" />
        </button>
      )}
    </div>
  );
}

function ExportStrip() {
  return (
    <section className="archive-export" aria-label="קטע להורדה" hidden>
      <div className="archive-export-header">
        <strong>קטע להורדה</strong>
        <time className="archive-export-stamp"></time>
      </div>
      <div className="archive-export-actions">
        <button type="button" className="button archive-clip-play">
          נגן קטע
        </button>
        <div className="recording-progress" dir="ltr">
          <time className="recording-elapsed">0:00</time>
          <input type="range" min="0" max="0" step="0.1" aria-label="מיקום בקטע להורדה" />
          <time className="recording-total">0:00</time>
        </div>
        <button type="button" className="button archive-download" aria-label="הורדת קטע" title="הורדת קטע">
          <CameraIcon name="download" />
          <span>הורדת קטע</span>
        </button>
      </div>
      <button type="button" className="button archive-clip-continue" hidden>
        המשך ברצף
      </button>
      <div className="archive-export-confirm" hidden>
        <p>הכנת ההורדה דורשת השהיית הצפייה בכרטיס.</p>
        <button type="button" className="button archive-export-prepare">
          השהה והכן הורדה
        </button>
        <button type="button" className="button archive-export-cancel">
          המשך לצפות
        </button>
      </div>
    </section>
  );
}

export function ArchiveTimePreview() {
  return <output className="archive-time-preview" dir="ltr" aria-hidden="true" hidden></output>;
}

export function ArchiveOverlay({ embedded = false, review = false }: { embedded?: boolean; review?: boolean }) {
  return (
    <>
      <div
        className={
          embedded
            ? 'archive-overlay camera-archive-dock'
            : review
              ? 'archive-overlay review-archive-dock'
              : 'archive-overlay'
        }
      >
        {embedded && (
          <>
            <button type="button" className="camera-archive-alert" hidden />
            <span className="sr-only camera-archive-announcement" role="status" aria-live="polite" />
            <div className="camera-archive-actions">
              <button type="button" className="button camera-archive-load" hidden>
                <CameraIcon name="refresh" />
                <span>טען הקלטות</span>
              </button>
              <button
                type="button"
                className="button camera-archive-return"
                aria-label="חזרה לשידור חי"
                title="חזרה לשידור חי"
                hidden
              >
                <CameraIcon name="camera" />
              </button>
              <TimelineDates compact />
              <span className="camera-archive-mode" role="status">
                חי
              </span>
              <EventPanel compact />
              <button
                type="button"
                className="button archive-gap-next"
                aria-label="המשך להקלטה הבאה"
                title="המשך להקלטה הבאה"
                hidden
              >
                <CameraIcon name="chevron-right" />
              </button>
              <details className="camera-archive-information" data-archive-popover>
                <summary
                  className="icon-button"
                  aria-label="פרטי הקלטות ואפשרויות נוספות"
                  title="פרטי הקלטות ואפשרויות נוספות"
                >
                  <svg aria-hidden="true" viewBox="0 0 24 24">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 11v6M12 7h.01" />
                  </svg>
                </summary>
                <div className="camera-archive-popover" popover="manual">
                  <strong>הקלטות מכרטיס הזיכרון</strong>
                  <time className="camera-archive-live-clock" aria-label="שעת השידור החי" dir="ltr" hidden></time>
                  <span className="camera-archive-catalog-info"></span>
                  <small className="archive-capture-local-only" hidden>
                    הקלטת הצפייה זמינה בממשק המצלמות המקומי. אפשר עדיין להוריד הקלטות מכרטיס הזיכרון.
                  </small>
                  <p className="archive-player-status" role="status"></p>
                  <p className="archive-navigation-status" role="status"></p>
                  <details className="camera-archive-calendar" hidden>
                    <summary className="button" aria-label="בחירת יום אחר" title="בחירת יום אחר">
                      <CameraIcon name="calendar" />
                      בחירת יום אחר
                    </summary>
                    <label>
                      יום הקלטה <input className="camera-archive-date" type="date" />
                    </label>
                  </details>
                  <button type="button" className="button camera-archive-browse" hidden>
                    רשימת קטעים
                  </button>
                </div>
              </details>
            </div>
          </>
        )}
        <ArchiveRail embedded={embedded} review={review} />
        {!embedded && (
          <>
            <ExportStrip />
            <div className="archive-media-bar">
              <small className="archive-capture-local-only" hidden>
                הקלטת הצפייה זמינה בממשק המצלמות המקומי. אפשר עדיין להוריד הקלטות מכרטיס הזיכרון.
              </small>
              <p className="archive-player-status" role="status"></p>
              <p className="archive-download-status" role="status"></p>
            </div>
          </>
        )}
        {!embedded && (
          <details className="archive-native-option" hidden>
            <summary>נגן מקומי של VLC · ניסיוני</summary>
            <label>
              קוד צימוד{' '}
              <input className="archive-native-pair" type="password" autoComplete="off" spellCheck={false} dir="ltr" />
            </label>
            <button type="button" className="button archive-native-open">
              פתח ב־VLC מקומי
            </button>
            <button type="button" className="button archive-native-return" hidden>
              חזור לנגן הדפדפן
            </button>
            <button type="button" className="button archive-native-recover" hidden>
              נסה בדפדפן ליד נקודת העצירה
            </button>
            <p className="archive-native-status" role="status">
              יש להפעיל במחשב את רכיב VLC של HomeHub ולהדביק ממנו את קוד הצימוד.
            </p>
          </details>
        )}
        {!embedded && (
          <>
            <p className="archive-navigation-status" role="status"></p>
            <button type="button" className="button archive-gap-next" hidden>
              המשך להקלטה הבאה
            </button>
          </>
        )}
      </div>
      {!embedded && (
        <button
          type="button"
          className="archive-timeline-trigger"
          aria-label="ציר הקלטות"
          aria-expanded="false"
          hidden
        />
      )}
    </>
  );
}

export function ArchivePlayer({ review = false }: { review?: boolean }) {
  return (
    <>
      <ArchiveSurface review={review} />
      <ArchiveOverlay review={review} />
    </>
  );
}
