// The window of the recordings on the live page. Its buttons and fields are filled and wired by the page scripts.
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { ArchivePlayer } from './archive-player.tsx';

export function ArchiveDialog() {
  return (
    <dialog className="archive-dialog" id="camera-archive" aria-labelledby="archive-title">
      <header className="archive-header">
        <span className="archive-icon">
          <Icon name="sd-card" />
        </span>
        <div className="archive-heading">
          <h2 id="archive-title">הקלטות מכרטיס הזיכרון</h2>
          <p id="archive-camera" dir="auto"></p>
        </div>
        <button type="button" className="icon-button archive-close" aria-label="סגירת הקלטות">
          <Icon name="close" />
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

function ArchivePicker() {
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
            <Icon name="chevron-right" />
          </button>
          <button
            type="button"
            className="button archive-date"
            aria-controls="archive-calendar"
            aria-expanded="false"
            disabled
          >
            <Icon name="calendar" />
            <span>תאריך</span>
          </button>
          <button
            type="button"
            className="icon-button archive-newer"
            title="יום הקלטה הבא"
            aria-label="יום הקלטה הבא"
            disabled
          >
            <Icon name="chevron-left" />
          </button>
        </div>
        <button type="button" className="icon-button archive-refresh" aria-label="רענון הקלטות" title="רענון הקלטות">
          <Icon name="refresh" />
        </button>
      </div>
      <ArchiveCalendar />
      <div className="archive-time" hidden>
        <div className="archive-time-header">
          <h3>שעת הקלטה</h3>
          <button type="button" className="button archive-events" aria-pressed="false">
            <Icon name="event" />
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
          <Icon name="chevron-right" />
          אירוע קודם
        </button>
        <button type="button" className="button archive-event-newer">
          אירוע הבא
          <Icon name="chevron-left" />
        </button>
      </div>
      <p className="archive-status" role="status"></p>
      <ul className="archive-list" aria-label="הקלטות בשעה שנבחרה"></ul>
    </section>
  );
}

function ArchiveCalendar() {
  return (
    <div id="archive-calendar" className="archive-calendar" hidden>
      <div className="calendar-nav">
        <button type="button" className="icon-button calendar-older" aria-label="חודש קודם">
          <Icon name="chevron-right" />
        </button>
        <strong className="calendar-month" aria-live="polite"></strong>
        <button type="button" className="icon-button calendar-newer" aria-label="חודש הבא">
          <Icon name="chevron-left" />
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
