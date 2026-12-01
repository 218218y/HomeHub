import { ThemeSlot } from './theme.tsx';

export function RecordingWorkspace() {
  return <>
  <header className="sitebar"><div className="sitebar-inner">
    <a className="button" href="/cameras/"><svg aria-hidden="true"><use href="/assets/icons.svg#grid" /></svg>מצלמות</a>
    <ThemeSlot />
  </div></header>
  <main className="review-main">
    <h1>הקלטות מצלמות</h1>
    <div className="review-layout">
      <section className="review-video" aria-label="נגן ההקלטות">
        <div className="archive-screen">
          <div className="archive-placeholder"><svg aria-hidden="true"><use href="/assets/icons.svg#sd-card" /></svg><p>בחרו תאריך ושעה לצפייה</p></div>
          <video playsInline muted preload="none" hidden></video>
          <output className="archive-time-preview" dir="ltr" aria-hidden="true" hidden></output>
          <button className="icon-button archive-fullscreen" type="button" aria-label="מסך מלא" title="מסך מלא"><svg aria-hidden="true"><use href="/assets/icons.svg#fullscreen" /></svg></button>
        </div>
        <div className="archive-overlay">
          <div className="recording-controls" hidden>
            <button className="icon-button recording-play" type="button" aria-label="נגן"><svg aria-hidden="true"><use href="/assets/icons.svg#play" /></svg></button>
            <div className="recording-progress" dir="ltr"><time className="recording-elapsed">0:00</time><input type="range" min="0" max="60" step="0.1" aria-label="מיקום בהקלטה" /><time className="recording-total">1:00</time></div>
            <button className="icon-button recording-audio" type="button" aria-label="הפעל שמע"><svg aria-hidden="true"><use href="/assets/icons.svg#mute" /></svg></button>
          </div>
          <section className="archive-day-rail" aria-label="ציר זמן יומי" hidden></section>
          <div className="archive-media-bar">
            <p className="archive-player-status" role="status"></p>
            <p className="archive-download-status" role="status"></p>
            <button type="button" className="button archive-download" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#download" /></svg><span>הורדת קטע</span></button>
          </div>
          <p id="review-message" role="status"></p>
          <button type="button" className="button archive-gap-next" hidden>המשך להקלטה הבאה</button>
        </div>
      </section>
      <aside className="review-navigation">
        <form id="review-time-form">
          <label htmlFor="review-camera">מצלמה</label>
          <select id="review-camera" disabled></select>
          <div className="review-date-time">
            <label>תאריך<input type="date" id="review-date" required disabled /></label>
            <label>שעה<input type="time" id="review-time" step="1" required disabled /></label>
          </div>
          <label id="review-occurrence-field" hidden>מופע השעה
            <select id="review-occurrence">
              <option value="0">המופע הראשון (שעון קיץ)</option>
              <option value="1">המופע השני (שעון חורף)</option>
            </select>
          </label>
          <button type="submit" className="button primary" id="review-show" disabled><svg aria-hidden="true"><use href="/assets/icons.svg#play" /></svg>הצג בשעה שנבחרה</button>
        </form>
        <div className="review-position"><span>זמן צפייה</span><time id="review-position" dir="ltr">—</time></div>
        <section id="review-available" className="archive-time" hidden>
          <div className="archive-time-header"><h3>שעות עם הקלטות במצלמה</h3></div>
          <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות"></div>
        </section>
      </aside>
    </div>
  </main>
  </>;
}
