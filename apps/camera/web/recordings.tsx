import { ArchivePlayer } from './archive-player.tsx';
import { ThemeSlot } from './theme.tsx';

export function RecordingWorkspace() {
  return <>
  <header className="sitebar"><div className="sitebar-inner">
    <a className="button" href="/cameras/"><svg aria-hidden="true"><use href="/assets/icons.svg#grid" /></svg>מצלמות</a>
    <ThemeSlot />
  </div></header>
  <main className="review-main">
    <h1 data-page-entry>הקלטות מצלמות</h1>
    <div className="review-layout">
      <section className="review-video" aria-label="נגן ההקלטות">
        <ArchivePlayer review />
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
        <p id="review-catalog-notice" className="archive-status" role="status"></p>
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
