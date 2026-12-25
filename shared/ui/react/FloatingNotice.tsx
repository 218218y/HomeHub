import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

type Kind = 'success' | 'info' | 'warning' | 'pending';
type Action = { label: string; run: () => void };
type Entry = { key: number; message: string; kind: Kind; source: string | undefined; action: Action | undefined };

export function NoticeStack({
  children,
  dialog = false,
  className = '',
  id,
}: {
  children: ReactNode;
  dialog?: boolean;
  className?: string;
  id?: string;
}) {
  const [container] = useState(() => (typeof document === 'undefined' ? null : document.createElement('div')));
  useLayoutEffect(() => {
    if (!container) return;
    container.className = ['operation-toast-slot', className].filter(Boolean).join(' ');
    if (id) container.id = id;
  }, [container, className, id]);
  useEffect(() => {
    if (!container) return;
    const host = dialog ? (document.querySelector('dialog:modal') ?? document.body) : document.body;
    host.append(container);
    return () => container.remove();
  }, [container, dialog]);
  return container && createPortal(children, container);
}

function NoticeCard({
  entry,
  id,
  dismiss,
  acknowledge,
  closeLabel,
}: {
  entry: Entry;
  id: string | undefined;
  dismiss: () => void;
  acknowledge: string;
  closeLabel: string;
}) {
  const [paused, setPaused] = useState(false);
  const close = useRef(dismiss);
  useEffect(() => {
    close.current = dismiss;
  }, [dismiss]);
  useEffect(() => {
    if (paused || entry.kind === 'warning' || entry.kind === 'pending') return;
    const timer = setTimeout(() => close.current(), 5000);
    return () => clearTimeout(timer);
  }, [entry, paused]);
  return (
    <div
      className="operation-toast"
      id={id}
      data-kind={entry.kind}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={event => {
        if (!event.currentTarget.contains(document.activeElement)) setPaused(false);
      }}
      onFocus={() => setPaused(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(':hover'))
          setPaused(false);
      }}
    >
      <div className="toast-content" role={entry.kind === 'warning' ? 'alert' : 'status'} aria-atomic="true">
        <span className="toast-icon" aria-hidden="true">
          {{ success: '✓', warning: '!', info: 'i', pending: '' }[entry.kind]}
        </span>
        <div className="toast-copy">
          {entry.source && <bdi className="toast-source">{entry.source}</bdi>}
          <span>{entry.message}</span>
        </div>
      </div>
      {entry.action && (
        <button
          type="button"
          onClick={() => {
            entry.action?.run();
            if (entry.kind !== 'warning') dismiss();
          }}
        >
          {entry.action.label}
        </button>
      )}
      {entry.kind !== 'pending' && (
        <button
          type="button"
          className="toast-dismiss"
          aria-label={entry.kind === 'warning' ? acknowledge : closeLabel}
          onClick={dismiss}
        >
          {entry.kind === 'warning' ? acknowledge : '×'}
        </button>
      )}
    </div>
  );
}

export function FloatingNotice({
  message,
  kind = 'success',
  source,
  action,
  id,
  ackLabel = 'אישור',
  closeLabel = 'סגירת הודעה',
  onDismiss,
  onEmpty,
}: {
  message?: string;
  kind?: Kind;
  source?: string;
  action?: Action;
  id?: string;
  ackLabel?: string;
  closeLabel?: string;
  onDismiss?: () => void;
  onEmpty?: () => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const next = useRef(0);
  const currentAction = useRef(action);
  useEffect(() => {
    currentAction.current = action;
  }, [action]);
  useEffect(() => {
    const entry = message && { key: ++next.current, message, kind, source, action: currentAction.current };
    setEntries(previous => {
      const retained = previous.filter(item => item.kind === 'warning');
      if (!entry || retained.some(item => item.message === message && item.source === source)) return retained;
      return [...retained, entry];
    });
  }, [message, kind, source]);
  return entries.map(entry => (
    <NoticeCard
      key={entry.key}
      entry={entry}
      id={entry.message === message ? id : undefined}
      acknowledge={ackLabel}
      closeLabel={closeLabel}
      dismiss={() => {
        setEntries(previous => previous.filter(item => item.key !== entry.key));
        if (entry.message === message && entry.source === source) onDismiss?.();
        if (entries.length === 1) onEmpty?.();
      }}
    />
  ));
}
