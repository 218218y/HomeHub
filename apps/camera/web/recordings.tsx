import { useContext } from 'react';
import { ArchivePlayer } from './archive-player.tsx';
import { ThemeSlot } from './theme.tsx';
import { CameraAssetPrefix, CameraIcon } from './page-assets.tsx';
import { initialReviewToolbar, ReviewToolbar } from './review-controls.tsx';

export function RecordingWorkspace() {
  const icons = useContext(CameraAssetPrefix) + 'assets/icons.svg';
  return (
    <>
      <header className="sitebar">
        <div className="sitebar-inner">
          <a className="button" href="../">
            <CameraIcon name="grid" />
            מצלמות
          </a>
          <ThemeSlot />
        </div>
      </header>
      <main className="review-main">
        <div className="review-heading">
          <h1 data-page-entry>הקלטות מצלמות</h1>
          <div id="review-toolbar">
            <ReviewToolbar icons={icons} state={initialReviewToolbar} />
          </div>
        </div>
        <div className="review-layout">
          <div className="review-grid" role="group" aria-label="חלוניות הקלטה"></div>
          <template id="review-tile-template">
            <section className="review-video">
              <div className="review-tile-heading">
                <h2></h2>
                <time className="review-tile-time" dir="ltr" hidden />
              </div>
              <ArchivePlayer review />
            </section>
          </template>
          <aside className="review-navigation" id="review-navigation" aria-label="מצלמות וזמן צפייה">
            <form id="review-time-form">
              <details className="review-camera-picker">
                <summary>
                  <span>מצלמות</span>
                  <span id="review-camera-count"></span>
                  <CameraIcon name="chevron-left" />
                </summary>
                <div id="review-camera" role="group" aria-label="מצלמות לצפייה"></div>
                <p className="review-camera-limit">עד ארבע מצלמות, עדשה אחת מכל מצלמה</p>
              </details>
              <p id="review-selection-message" className="archive-status" role="status"></p>
              <div className="review-date-time">
                <label>
                  תאריך
                  <input type="date" id="review-date" required disabled />
                </label>
                <label>
                  שעה
                  <input type="time" id="review-time" step="1" required disabled />
                </label>
              </div>
              <label id="review-occurrence-field" hidden>
                מופע השעה
                <select id="review-occurrence">
                  <option value="0">המופע הראשון (שעון קיץ)</option>
                  <option value="1">המופע השני (שעון חורף)</option>
                </select>
              </label>
              <button type="submit" className="button primary" id="review-show" disabled>
                <CameraIcon name="play" />
                הצג בשעה שנבחרה
              </button>
            </form>
            <p id="review-catalog-notice" className="archive-status" role="status"></p>
            <div className="review-position">
              <span>זמן צפייה</span>
              <time id="review-position" dir="ltr">
                —
              </time>
            </div>
            <section id="review-available" className="archive-time" hidden>
              <div className="archive-time-header">
                <h3>שעות עם הקלטות</h3>
              </div>
              <div className="archive-timeline" dir="ltr" role="group" aria-label="שעות עם הקלטות"></div>
            </section>
          </aside>
        </div>
      </main>
    </>
  );
}
