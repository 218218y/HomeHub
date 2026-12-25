// The windows of the live page. Their buttons and fields are filled and wired by the page scripts.
import { CameraIcon } from './page-assets.tsx';
import { ArchivePlayer } from './archive-player.tsx';

export function DeviceSettingsDialog() {
  return (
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
  );
}

export function PowerDialog() {
  return (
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
  );
}

export function ArchiveDialog() {
  return (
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
        <ArchivePicker />
      </div>
    </dialog>
  );
}

export function ArchivePicker() {
  return (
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
        <button type="button" className="icon-button archive-refresh" aria-label="רענון הקלטות" title="רענון הקלטות">
          <CameraIcon name="refresh" />
        </button>
      </div>
      <ArchiveCalendar />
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
  );
}

export function ArchiveCalendar() {
  return (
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
  );
}
