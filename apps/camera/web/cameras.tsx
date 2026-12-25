import { ArchiveOverlay, ArchiveSurface, ArchiveTimePreview } from './archive-player.tsx';
import { CameraColumns, CameraSettings } from './camera-settings.tsx';
import { ThemeSlot } from './theme.tsx';
import { CameraIcon } from './page-assets.tsx';
import { DeviceSettingsDialog, PowerDialog, ArchiveDialog } from './camera-dialogs.tsx';
import { CameraCard } from './camera-card.tsx';

export function LiveWorkspace() {
  return (
    <>
      <SiteBar />
      <main className="cameras-main">
        <h1 className="sr-only">מצלמות</h1>
        <div id="reorder-hint" className="workspace-note" hidden>
          <span id="edit-camera-guide">לחצו על שם כדי לערוך אותו. </span>לחצו לחיצה ארוכה על תמונת המצלמה, גררו ושחררו
          מעל החלונית המסומנת, או שנו את הסדר בעזרת החצים.
        </div>
        <FocusBar />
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
      <CatalogNotice />
      <div id="camera-account-controls" />
      <div id="camera-edit-controls" />
      <DeviceSettingsDialog />
      <PowerDialog />
      <ArchiveDialog />
      <template id="camera-archive-template">
        <ArchiveSurface embedded />
        <ArchiveTimePreview />
        <ArchiveOverlay embedded />
      </template>
      <CameraCard />
    </>
  );
}

function SiteBar() {
  return (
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
  );
}

function FocusBar() {
  return (
    <div id="focus-bar" className="focus-bar" hidden>
      <button type="button" className="button" id="leave-focus">
        <CameraIcon name="grid" />
        חזרה לכל המצלמות
      </button>
      <button type="button" className="icon-button" id="focus-previous" aria-label="מצלמה קודמת" title="מצלמה קודמת">
        ‹
      </button>
      <button type="button" className="icon-button" id="focus-next" aria-label="מצלמה הבאה" title="מצלמה הבאה">
        ›
      </button>
      <button type="button" className="button" id="retry-direct" hidden>
        חבר שליטה בכיוון
      </button>
    </div>
  );
}

function CatalogNotice() {
  return (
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
  );
}
