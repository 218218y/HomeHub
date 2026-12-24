import { ArchiveOverlay, ArchivePlayer, ArchiveSurface, ArchiveTimePreview } from './archive-player.tsx';
import { CameraColumns, CameraSettings } from './camera-settings.tsx';
import { ThemeSlot } from './theme.tsx';
import { CameraIcon } from './page-assets.tsx';

export function LiveWorkspace() {
  return (
    <>
      <header className="sitebar">
        <div className="sitebar-inner camera-sitebar">
          <a className="brand-mark" href="/" aria-label="דף הבית" title="דף הבית">
            <CameraIcon name="home" />
          </a>
          <nav id="camera-room-filter" className="camera-rooms" aria-label="חדרי מצלמות" hidden />
          <div className="toolbar" role="group" aria-label="בקרי מצלמות">
            <a
              className="icon-button toolbar-icon"
              id="open-recordings"
              href="recordings/"
              aria-label="הקלטות"
              title="הקלטות"
            >
              <CameraIcon name="sd-card" />
            </a>
            <button
              type="button"
              className="icon-button toolbar-icon"
              id="start-all"
              aria-label="נגן הכול"
              title="הפעל את כל הערוצים הזמינים"
              disabled
            >
              <CameraIcon name="play" />
            </button>
            <button
              type="button"
              className="icon-button toolbar-icon"
              id="stop-all"
              aria-label="עצור הכול"
              title="עצור הכול"
              disabled
            >
              <CameraIcon name="stop" />
            </button>
            <span className="toolbar-divider" aria-hidden="true"></span>
            <div id="camera-columns-controls" className="settings-slot">
              <CameraColumns value="auto" />
            </div>
            <button
              type="button"
              className="icon-button toolbar-icon"
              id="refresh"
              aria-label="רענון רשימת מצלמות"
              title="רענון רשימת מצלמות"
            >
              <CameraIcon name="refresh" />
            </button>
            <div id="camera-settings-controls" className="settings-slot">
              <CameraSettings />
            </div>
            <ThemeSlot />
          </div>
        </div>
      </header>
      <main className="cameras-main">
        <h1 className="sr-only">מצלמות</h1>
        <div id="reorder-hint" className="workspace-note" hidden>
          <span id="edit-camera-guide">לחצו על שם כדי לערוך אותו. </span>לחצו לחיצה ארוכה על תמונת המצלמה, גררו ושחררו
          מעל החלונית המסומנת, או שנו את הסדר בעזרת החצים.
        </div>
        <div id="focus-bar" className="focus-bar" hidden>
          <button type="button" className="button" id="leave-focus">
            <CameraIcon name="grid" />
            חזרה לכל המצלמות
          </button>
          <button
            type="button"
            className="icon-button"
            id="focus-previous"
            aria-label="מצלמה קודמת"
            title="מצלמה קודמת"
          >
            ‹
          </button>
          <button type="button" className="icon-button" id="focus-next" aria-label="מצלמה הבאה" title="מצלמה הבאה">
            ›
          </button>
          <button type="button" className="button" id="retry-direct" hidden>
            חבר שליטה בכיוון
          </button>
        </div>
        <section className="camera-grid" id="camera-grid" aria-label="תצוגת מצלמות" data-columns="auto"></section>
        <div className="empty-state" id="empty">
          <span className="empty-icon">
            <CameraIcon name="camera" />
          </span>
          <h2 id="empty-title">מכין את תצוגת המצלמות</h2>
          <p id="empty-detail"></p>
          <button type="button" className="button" id="try-again" hidden>
            נסה שוב
          </button>
        </div>
        <p className="sr-only" id="layout-announcement" aria-live="polite"></p>
      </main>
      <aside id="catalog-status" className="operation-toast-slot" aria-label="הודעות מצלמות"></aside>
      <template id="catalog-notice-template">
        <div className="operation-toast" data-kind="warning">
          <div className="toast-content" role="alert" aria-atomic="true">
            <span className="toast-icon" aria-hidden="true">
              !
            </span>
            <span className="toast-copy"></span>
          </div>
          <button type="button" aria-label="אישור הודעה">
            אישור
          </button>
        </div>
      </template>
      <div id="camera-account-controls" />
      <div id="camera-edit-controls" />
      <dialog className="camera-edit" id="camera-device-settings" aria-labelledby="camera-device-settings-title">
        <h2 id="camera-device-settings-title">הגדרות מצלמה</h2>
        <p id="camera-device-settings-name" dir="auto" />
        <p id="camera-device-settings-status" role="status" />
        <label className="setting-switch" id="camera-device-settings-power-row" hidden>
          <span className="setting-switch-copy">
            <strong>מצלמה פעילה</strong>
            <small id="camera-device-settings-power-detail">הפעלת המצלמה והשידור שלה</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label="מצלמה פעילה"
            aria-describedby="camera-device-settings-power-detail"
            id="camera-device-settings-power"
          />
        </label>
        <div id="camera-device-settings-fields" className="camera-device-settings-fields" />
        <form method="dialog" className="camera-edit-actions">
          <button type="button" className="button" id="camera-device-settings-refresh">
            רענון
          </button>
          <button type="submit" className="button primary">
            סגירה
          </button>
        </form>
      </dialog>
      <dialog
        className="camera-edit"
        id="camera-power-confirm"
        aria-labelledby="camera-power-heading"
        aria-describedby="camera-power-message"
      >
        <form method="dialog">
          <h2 id="camera-power-heading">שינוי מצב המצלמה</h2>
          <p id="camera-power-message" />
          <div className="camera-edit-actions">
            <button type="submit" className="button primary" value="confirm">
              אישור
            </button>
            <button type="submit" className="button" value="cancel">
              ביטול
            </button>
          </div>
        </form>
      </dialog>
      <dialog className="archive-dialog" id="camera-archive" aria-labelledby="archive-title">
        <header className="archive-header">
          <span className="archive-icon">
            <CameraIcon name="sd-card" />
          </span>
          <div className="archive-heading">
            <h2 id="archive-title">הקלטות מכרטיס הזיכרון</h2>
            <p id="archive-camera" dir="auto"></p>
          </div>
          <button type="button" className="icon-button archive-close" aria-label="סגירת הקלטות">
            <CameraIcon name="close" />
          </button>
        </header>
        <div className="archive-body">
          <section className="archive-playback" aria-label="נגן הקלטות">
            <ArchivePlayer />
          </section>
          <section className="archive-picker" aria-label="בחירת הקלטה">
            <div className="archive-filters">
              <div className="archive-date-controls">
                <button
                  type="button"
                  className="icon-button archive-older"
                  title="יום הקלטה קודם"
                  aria-label="יום הקלטה קודם"
                  disabled
                >
                  <CameraIcon name="chevron-right" />
                </button>
                <button
                  type="button"
                  className="button archive-date"
                  aria-controls="archive-calendar"
                  aria-expanded="false"
                  disabled
                >
                  <CameraIcon name="calendar" />
                  <span>תאריך</span>
                </button>
                <button
                  type="button"
                  className="icon-button archive-newer"
                  title="יום הקלטה הבא"
                  aria-label="יום הקלטה הבא"
                  disabled
                >
                  <CameraIcon name="chevron-left" />
                </button>
              </div>
              <button
                type="button"
                className="icon-button archive-refresh"
                aria-label="רענון הקלטות"
                title="רענון הקלטות"
              >
                <CameraIcon name="refresh" />
              </button>
            </div>
            <div id="archive-calendar" className="archive-calendar" hidden>
              <div className="calendar-nav">
                <button type="button" className="icon-button calendar-older" aria-label="חודש קודם">
                  <CameraIcon name="chevron-right" />
                </button>
                <strong className="calendar-month" aria-live="polite"></strong>
                <button type="button" className="icon-button calendar-newer" aria-label="חודש הבא">
                  <CameraIcon name="chevron-left" />
                </button>
              </div>
              <div className="calendar-week" aria-hidden="true">
                <span>א׳</span>
                <span>ב׳</span>
                <span>ג׳</span>
                <span>ד׳</span>
                <span>ה׳</span>
                <span>ו׳</span>
                <span>ש׳</span>
              </div>
              <div className="calendar-days" role="group" aria-label="בחירת יום הקלטה"></div>
            </div>
            <div className="archive-time" hidden>
              <div className="archive-time-header">
                <h3>שעת הקלטה</h3>
                <button type="button" className="button archive-events" aria-pressed="false">
                  <CameraIcon name="event" />
                  אירועים בלבד
                </button>
              </div>
              <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות"></div>
            </div>
            <div className="archive-list-heading" hidden>
              <h3>הקלטות</h3>
              <span className="archive-hour" dir="ltr"></span>
            </div>
            <div className="archive-event-nav" role="group" aria-label="דילוג בין אירועים" hidden>
              <button type="button" className="button archive-event-older">
                <CameraIcon name="chevron-right" />
                אירוע קודם
              </button>
              <button type="button" className="button archive-event-newer">
                אירוע הבא
                <CameraIcon name="chevron-left" />
              </button>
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
          <button
            type="button"
            className="archive-timeline-trigger"
            aria-label="ציר הקלטות"
            aria-expanded="false"
            hidden
          />
          <div className="tile-screen">
            <div className="video-layer"></div>
            <h2 className="tile-name">
              <button type="button" data-action="edit" aria-haspopup="dialog" dir="auto" />
            </h2>
            <div className="tile-quality" data-no-reorder hidden />
            <div className="tile-action-stack" data-no-reorder>
              <button type="button" className="tile-button action-more" data-action="more" aria-expanded="false">
                <CameraIcon name="more-vertical" />
              </button>
              <div className="tile-actions" role="group" aria-label="פעולות מצלמה" hidden>
                <button type="button" className="tile-button" data-action="settings" aria-haspopup="dialog" hidden>
                  <CameraIcon name="settings" />
                </button>
                <button type="button" className="tile-button action-size" data-action="size">
                  <CameraIcon name="widen" />
                </button>
                <button
                  type="button"
                  className="tile-button action-record"
                  data-action="record"
                  aria-label="הקלט שידור חי"
                  aria-pressed="false"
                  hidden
                >
                  <span className="record-glyph" aria-hidden="true" />
                </button>
              </div>
              <button type="button" className="tile-button action-fullscreen" data-action="fullscreen">
                <CameraIcon name="expand-diagonal" />
              </button>
            </div>
            <div className="order-actions" role="group" aria-label="סידור מצלמה">
              <button type="button" className="tile-button" data-action="previous">
                <CameraIcon name="up" />
              </button>
              <button type="button" className="tile-button" data-action="next">
                <CameraIcon name="down" />
              </button>
            </div>
            <div className="tile-stack tile-controls" role="group" aria-label="שמע ודיבור">
              <button
                type="button"
                className="tile-button action-talk"
                data-action="talk"
                aria-label="פתח דיבור דו־צדדי"
                aria-pressed="false"
                hidden
              >
                <CameraIcon name="microphone" />
              </button>
            </div>
            <div className="live-recording" hidden>
              <span className="live-recording-status" role="status" />
              <output className="live-recording-time" aria-live="off" dir="ltr" />
              <button className="button" type="button" hidden>
                הורד קובץ
              </button>
            </div>
            <div className="tile-screen-status" />
            <p className="talk-status" role="status" hidden></p>
            <button type="button" className="tile-button tile-controls open-camera" data-action="focus">
              <CameraIcon name="focus" />
            </button>
            <div className="playback" />
            <div className="tile-recovery" />
          </div>
        </article>
      </template>
    </>
  );
}
