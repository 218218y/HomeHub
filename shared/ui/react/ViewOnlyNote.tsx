import { viewOnlyNotice, viewOnlyPage } from './device-client';
import './view-only-note.css';

export function ViewOnlyNote() {
  return viewOnlyPage() ? (
    <p className="view-only-note" role="status">
      {viewOnlyNotice()}
    </p>
  ) : null;
}
