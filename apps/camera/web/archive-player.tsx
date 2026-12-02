export function ArchivePlayer({ review = false }: { review?: boolean }) {
  return <>
    <div className="archive-screen">
      <div className="archive-placeholder"><svg aria-hidden="true"><use href={review ? "/assets/icons.svg#sd-card" : "/assets/icons.svg#play"} /></svg><p>{review ? "בחרו תאריך ושעה לצפייה" : "בחרו הקלטה כדי לצפות בה"}</p></div>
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
      <section className="archive-day-rail" aria-label="ציר זמן יומי" hidden>
        <div className="day-rail-header">
          <div className="day-rail-dates" role="group" aria-label="ימי הקלטה"></div>
          <time className="day-rail-clock" dir="ltr" aria-label="שעת צפייה"></time>
          <button type="button" className="button archive-download" aria-label="הורדת קטע" title="הורדת קטע" hidden><svg aria-hidden="true"><use href="/assets/icons.svg#download" /></svg><span>הורדת קטע</span></button>
        </div>
        <div className="day-rail-track" dir="ltr">
          <div className="day-rail-spans" aria-hidden="true"></div>
          <div className="day-rail-ticks" aria-hidden="true"></div>
          <div className="day-rail-marker" aria-hidden="true"></div>
          <input type="range" min="0" max="1" step="1" aria-label="שעה בציר ההקלטות" title="גלגלת או צביטה לזום · גרירה לניווט · מקלדת: חצים, + ו־−" />
        </div>
      </section>
      <div className="archive-media-bar">
        <p className="archive-player-status" role="status"></p>
        <p className="archive-download-status" role="status"></p>
      </div>
      <details className="archive-native-option" hidden>
        <summary>נגן מקומי של VLC · ניסיוני</summary>
        <label>קוד צימוד <input className="archive-native-pair" type="password" autoComplete="off" spellCheck={false} dir="ltr" /></label>
        <button type="button" className="button archive-native-open">פתח ב־VLC מקומי</button>
        <button type="button" className="button archive-native-return" hidden>חזור לנגן הדפדפן</button>
        <button type="button" className="button archive-native-recover" hidden>נסה בדפדפן ליד נקודת העצירה</button>
        <p className="archive-native-status" role="status">יש להפעיל במחשב את רכיב VLC של HomeHub ולהדביק ממנו את קוד הצימוד.</p>
      </details>
      {review && <p id="review-message" role="status"></p>}
      <button type="button" className="button archive-gap-next" hidden>המשך להקלטה הבאה</button>
    </div>
  </>;
}
