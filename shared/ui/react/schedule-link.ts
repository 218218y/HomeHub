import { useRef } from 'react';
export function useScheduleRequest() {
  const current = useRef<{ key: string; body: string } | null>(null);
  const query = (body: unknown, existing?: { id?: string; editVersion?: string }) => {
    if (existing?.id) return versionQuery(existing);
    const encoded = JSON.stringify(body);
    if (!current.current || current.current.body !== encoded)
      current.current = {
        key:
          crypto.randomUUID?.() ??
          '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c =>
            (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0]! & (15 >> (Number(c) / 4)))).toString(16),
          ),
        body: encoded,
      };
    return '?mutation=' + current.current.key;
  };
  return {
    scheduleQuery: query,
    resetScheduleRequest: () => {
      current.current = null;
    },
  };
}
export function versionQuery(row: { editVersion?: string }) {
  return row.editVersion ? '?expected=' + encodeURIComponent(row.editVersion) : '';
}
export function scheduleTarget(id: string) {
  if (!globalThis.location?.hash.startsWith('#schedules?')) return {};
  const wanted = new URLSearchParams(location.hash.slice(11)).get('id');
  if (id !== wanted) return {};
  return {
    ref: (element: HTMLElement | null) => {
      if (element && !element.dataset.located) {
        element.dataset.located = 'true';
        element.scrollIntoView?.({ block: 'center' });
        element.focus({ preventScroll: true });
      }
    },
    tabIndex: -1,
    style: { outline: '2px solid var(--accent)', outlineOffset: '-2px' },
  };
}
