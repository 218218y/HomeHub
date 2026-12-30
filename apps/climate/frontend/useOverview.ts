import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, decodeOverview, mount, type Display, type Overview } from './api';
import { displayKey, readDeviceDisplay, saveDeviceDisplay } from './device-display';
import { applicationSocket, jsonObject } from '../../../shared/ui/react/device-client';
import type { Reading } from '../../../shared/ui/react/usePolling';
import { resolvedTheme, subscribePresentation, themePreference } from '../../../shared/ui/react/presentation';

export const defaultView: Omit<Display, 'network'> = {
  theme: 'system',
  layout: 'cards',
  size: 'normal',
  sort: 'manual',
  order: [],
};
export const defaultDisplay: Display = { ...defaultView, network: null };
const empty: Overview = {
  devices: [],
  schedules: [],
  groups: [],
  display: defaultDisplay,
  timers: [],
  discovery: null,
  health: null,
  history: [],
};
// The service sends a snapshot at least every 20 seconds. Silence for two of those
// periods means the socket is dead, whether or not the browser has noticed.
const socketSilence = 45_000;

/** What stays this page's own once the service has answered a write. */
function withoutNetwork(display: Partial<Display> | undefined) {
  if (!mount) return undefined;
  const own = { ...display };
  delete own.network;
  return own;
}

/** The state of the service: its latest snapshot, the link that brings it, and the display preferences kept with it. */
export function useOverview(fail: (error: unknown) => void) {
  const [snapshot, setSnapshot] = useState<Overview>();
  // What this page shows instead of the display that the service keeps: a write that is
  // still on its way, or behind the gateway the choices of this device.
  const [ownDisplay, setOwnDisplay] = useState<Partial<Display> | undefined>(() =>
    mount ? readDeviceDisplay() : undefined,
  );
  useEffect(() => {
    if (!mount) return;
    const sync = (event: StorageEvent) => {
      if (event.key === displayKey || event.key === null) setOwnDisplay(readDeviceDisplay());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const latest = useRef<Overview>(empty);
  const writes = useRef<Promise<void>>(Promise.resolve());
  const writeId = useRef(0);
  const revision = useRef(0);
  const theme = useSyncExternalStore(subscribePresentation, resolvedTheme);
  const preference = useSyncExternalStore(subscribePresentation, themePreference);
  const display = snapshot?.display ?? defaultDisplay;
  const data: Overview = { ...(snapshot ?? empty), display: { ...display, ...ownDisplay, theme: preference } };
  const [connected, setConnected] = useState(false);
  const [connectionFailed, setConnectionFailed] = useState(false);
  // For work that starts later than the render that offered it, such as a confirmation.
  const connectedNow = useRef(false);
  connectedNow.current = connected;
  const losses = useRef(0);
  function accept(next: Overview) {
    revision.current++;
    latest.current = next;
    window.homeHubPresentation?.cache(next.display.theme);
    setSnapshot(next);
  }
  async function refresh() {
    const started = revision.current;
    const next = await api('/overview', decodeOverview);
    if (started !== revision.current) return false;
    accept(next);
    return true;
  }
  // Only a snapshot that was shown, on a link that has not dropped since, means connected.
  async function reconnected() {
    const before = losses.current;
    return (await refresh()) && before === losses.current;
  }

  useEffect(() => {
    let closed = false;
    let socket: WebSocket;
    let delay = 800;
    let timer = 0;
    let watchdog = 0;
    const connect = () => {
      if (closed) return;
      const current = (socket = applicationSocket(mount + '/api/events'));
      // A dead socket may not report its own close for minutes, so the retry
      // does not wait for that event.
      const lost = () => {
        if (closed || socket !== current || !current.onclose) return;
        current.onmessage = current.onclose = null;
        current.close();
        clearTimeout(watchdog);
        losses.current++;
        setConnected(false);
        setConnectionFailed(true);
        timer = window.setTimeout(async () => {
          await fetch(mount + '/', { cache: 'no-store', signal: AbortSignal.timeout(4000) }).catch(() => undefined);
          connect();
        }, delay);
        delay = Math.min(10_000, delay * 2);
      };
      clearTimeout(watchdog);
      watchdog = window.setTimeout(lost, socketSilence);
      current.onmessage = e => {
        if (closed) return;
        try {
          accept(decodeOverview(JSON.parse(e.data)));
          setConnected(true);
          delay = 800;
          clearTimeout(watchdog);
          watchdog = window.setTimeout(lost, socketSilence);
        } catch {
          lost();
        }
      };
      current.onclose = lost;
    };
    void reconnected()
      .then(live => {
        if (live && !closed) setConnected(true);
      })
      .catch(() => {
        if (!closed) setConnectionFailed(true);
      });
    connect();
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted || closed) return;
      void reconnected()
        .then(live => {
          if (live && !closed) setConnected(true);
        })
        .catch(() => {
          if (!closed) {
            setConnected(false);
            setConnectionFailed(true);
          }
        });
    };
    window.addEventListener('pageshow', restore);
    return () => {
      closed = true;
      socket?.close();
      clearTimeout(timer);
      clearTimeout(watchdog);
      window.removeEventListener('pageshow', restore);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- One connection for the life of the page; its state is in refs.
  }, []);

  // The same four states as every other screen, see usePolling. A page that never lost its link is still loading.
  const freshness: Reading<unknown>['freshness'] = connected
    ? 'current'
    : snapshot
      ? connectionFailed
        ? 'stale'
        : 'refreshing'
      : connectionFailed
        ? 'unavailable'
        : 'loading';

  function changeDisplay({ theme, ...patch }: Partial<Display>) {
    if (theme) window.homeHubPresentation?.set(theme);
    if (!Object.keys(patch).length || !snapshot || !connected) return;
    if (mount) {
      // Through the gateway each device keeps its own view. Only the network belongs to the service.
      const { network, ...view } = patch;
      if (Object.keys(view).length) {
        const own = { ...readDeviceDisplay(), ...view };
        if (saveDeviceDisplay(own)) setOwnDisplay(own);
        else {
          setOwnDisplay(previous => ({ ...previous, ...view }));
          fail(new Error('העדפות התצוגה לא נשמרו בדפדפן. השינוי תקף למסך הנוכחי בלבד.'));
        }
      }
      if (network === undefined) return;
      patch = { network };
    }
    const id = ++writeId.current;
    setOwnDisplay(previous => ({ ...previous, ...patch }));
    writes.current = writes.current.then(async () => {
      try {
        const display = { ...latest.current.display, ...patch };
        const started = revision.current;
        await api('/display', jsonObject, 'PUT', display, undefined, { keepalive: true });
        if (started === revision.current) accept({ ...latest.current, display });
        await refresh().catch(fail);
      } catch (error) {
        fail(error);
        void refresh().catch(() => undefined);
      } finally {
        if (id === writeId.current) setOwnDisplay(withoutNetwork);
      }
    });
  }
  return { data, snapshot, theme, connected, connectedNow, freshness, refresh, changeDisplay };
}
