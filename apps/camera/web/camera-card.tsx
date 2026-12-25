// One camera on the live page. The page copies this template for every camera.
import { CameraIcon } from './page-assets.tsx';

export function CameraCard() {
  return (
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
  );
}
