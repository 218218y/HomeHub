// A conversation through a camera: its button and its message, on the camera page and on the home page.
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import type { TalkView } from '../public/live-talk.js';

export function TalkButton({
  view,
  idle = 'פתח דיבור דו־צדדי',
  name,
  hidden,
  disabled,
  press,
}: {
  view: TalkView;
  /** What the button does while there is no conversation. */
  idle?: string | undefined;
  /** The camera, where the page shows more than one. */
  name?: string;
  hidden: boolean;
  disabled: boolean;
  press: () => void;
}) {
  const label = view.label ?? idle;
  return (
    <button
      type="button"
      className="tile-button action-talk"
      data-action="talk"
      data-recovery={view.recovery || undefined}
      title={label}
      aria-label={name ? `${label} – ${name}` : label}
      aria-pressed={view.active}
      aria-busy={view.busy || undefined}
      hidden={hidden}
      disabled={disabled}
      onClick={press}
      onKeyDown={event => {
        // A held key must not open a conversation and close it again.
        if (event.key === 'Enter' && event.repeat) event.preventDefault();
      }}
    >
      <Icon name="microphone" />
    </button>
  );
}

export function TalkStatus({ view }: { view: TalkView }) {
  return (
    <p className="talk-status" role="status" data-warning={view.warning ? '' : undefined} hidden={!view.message}>
      {view.message}
    </p>
  );
}
