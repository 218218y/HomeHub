// What a workspace of recordings says: about the chosen time, and over the picture itself.
import type { WorkspaceView } from '../public/archive-view.js';
import { flag } from './mounted-view.tsx';

export function Notice({ notice: { text, important } }: Pick<WorkspaceView, 'notice'>) {
  return (
    <p className="archive-navigation-status" role="status" data-important={flag(important)}>
      {text}
    </p>
  );
}

/** The time that is pointed at on the ruler, or a short notice. */
export function TimePreview({ preview }: Pick<WorkspaceView, 'preview'>) {
  return (
    <output
      className="archive-time-preview"
      dir="ltr"
      aria-hidden="true"
      data-notice={flag(!!preview?.notice)}
      hidden={!preview}
    >
      {preview?.text}
    </output>
  );
}

/** Away from home the button that records the viewing is missing. */
export function LocalRecordingNote({ remote }: Pick<WorkspaceView, 'remote'>) {
  if (!remote) return null;
  return (
    <small className="archive-capture-local-only">
      הקלטת הצפייה זמינה בממשק המצלמות המקומי. אפשר עדיין להוריד הקלטות מכרטיס הזיכרון.
    </small>
  );
}
