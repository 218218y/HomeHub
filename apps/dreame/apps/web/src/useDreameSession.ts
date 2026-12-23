import { useCallback, useEffect, useRef, useState } from 'react';
import { emptySnapshot, type Device, type Snapshot } from '../../../packages/api-contracts';
import {
  decodeBootstrap,
  decodeSnapshot,
  type Bootstrap,
  type DefaultDevice,
} from '../../../packages/api-contracts/decode';
import { viewOnlyPage } from '../../../../../shared/ui/react/device-client.ts';
import { prefix, read, runtimePath } from './api';

const tabDevice = 'dreame.tab.device';
// The robot last chosen explicitly in this browser, for a tab that has none.
const lastDevice = 'dreame.device.last';

function getTabDevice() {
  try {
    return window.sessionStorage.getItem(tabDevice);
  } catch {
    return null;
  }
}

function rememberTabDevice(id?: string) {
  try {
    if (id) window.sessionStorage.setItem(tabDevice, id);
    else window.sessionStorage.removeItem(tabDevice);
  } catch {
    /* Browsers can disable session storage. */
  }
}

function getLastDevice() {
  try {
    return window.localStorage.getItem(lastDevice);
  } catch {
    return null;
  }
}

export function rememberChosenDevice(id: string) {
  try {
    window.localStorage.setItem(lastDevice, id);
  } catch {
    /* Browsers can disable local storage; the tab still keeps its robot. */
  }
}

export function useDreameSession() {
  const [realState, setRealState] = useState<Snapshot>(emptySnapshot);
  const [available, setAvailable] = useState(true);
  const [engineVersion, setEngineVersion] = useState<string>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [defaultDevice, setDefaultDevice] = useState<DefaultDevice>();
  const [csrf, setCsrf] = useState('');
  const [streamLost, setStreamLost] = useState(false);
  const scopedView = useRef<Snapshot | null>(null);
  const subscribe = useRef<(snapshot: Snapshot) => void>(() => {});
  const mapVisible = useRef(false);
  const setMapVisible = useCallback((visible: boolean) => {
    if (mapVisible.current === visible) return;
    mapVisible.current = visible;
    if (scopedView.current) subscribe.current(scopedView.current);
  }, []);
  const refreshLink = useRef<() => void>(() => {});
  const viewRevision = useRef(0);
  const refreshSession = useCallback(() => refreshLink.current(), []);

  const applySession = useCallback((session: Bootstrap) => {
    setCsrf(session.csrf);
    setEngineVersion(session.engineVersion);
    setRealState(session.snapshot);
    setDevices(session.devices);
    setDefaultDevice(session.defaultDevice);
    setAvailable(true);
  }, []);

  const showDevice = useCallback((snapshot: Snapshot) => {
    viewRevision.current++;
    scopedView.current = snapshot.runtimeGeneration && snapshot.device ? snapshot : null;
    if (snapshot.runtimeGeneration && snapshot.device) rememberTabDevice(snapshot.device.id);
    setRealState(snapshot);
    if (snapshot.devices) setDevices(snapshot.devices);
    if (scopedView.current) subscribe.current(snapshot);
  }, []);

  const clearDevice = useCallback(() => {
    viewRevision.current++;
    scopedView.current = null;
    rememberTabDevice();
    setRealState(emptySnapshot);
    setDevices([]);
    subscribe.current(emptySnapshot);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let retry: number | undefined;
    let watchdog: number | undefined;
    let connectionAttempt = 0;
    function reconnect() {
      if (controller.signal.aborted) return;
      setStreamLost(true);
      stream?.close();
      stream = undefined;
      window.clearTimeout(watchdog);
      window.clearTimeout(retry);
      retry = window.setTimeout(() => void attach(), 2500);
    }
    function keepAlive() {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(reconnect, 36_000);
    }
    function openStream(view: Snapshot) {
      stream?.close();
      window.clearTimeout(retry);
      const path = mapVisible.current && view.runtimeGeneration ? '/events?mapPose=1' : '/events';
      const connection = new EventSource(prefix + runtimePath(path, view));
      stream = connection;
      keepAlive();
      connection.addEventListener?.('heartbeat', () => {
        if (stream === connection) keepAlive();
      });
      connection.onmessage = event => {
        if (stream !== connection) return;
        try {
          const next = decodeSnapshot(JSON.parse(event.data));
          const pinned = scopedView.current;
          if (
            pinned &&
            (next.device?.id !== pinned.device?.id || next.runtimeGeneration !== pinned.runtimeGeneration)
          ) {
            if ((!next.device && next.connection === 'signedOut') || next.device?.id === pinned.device?.id) reconnect();
            return;
          }
          if (!pinned && next.runtimeGeneration && next.device) {
            showDevice(next);
            return;
          }
          setRealState(next);
          if (next.devices) setDevices(next.devices);
          setStreamLost(false);
          keepAlive();
        } catch {
          reconnect();
        }
      };
      connection.onerror = () => {
        if (stream === connection) reconnect();
      };
    }
    subscribe.current = openStream;
    async function attach() {
      const revision = viewRevision.current;
      const attempt = ++connectionAttempt;
      const current = () =>
        !controller.signal.aborted && revision === viewRevision.current && attempt === connectionAttempt;
      try {
        const body = await read('/session', decodeBootstrap, 'GET', undefined, undefined, controller.signal);
        if (!current()) return;
        // This tab's robot, then the one last chosen in this browser, then the
        // home's default. A robot that is no longer listed is skipped, and with
        // none of them the tab shows the robot this computer's engine selected.
        const preferred = [
          scopedView.current?.device?.id,
          getTabDevice(),
          getLastDevice(),
          body.defaultDevice?.id,
        ].find(id => id && body.devices.some(device => device.id === id));
        let snapshot = body.snapshot;
        // Opening another robot's view is a gateway write. A view-only account
        // follows the robot the home selected instead of retrying a refusal.
        if (body.deviceRouting && !viewOnlyPage() && preferred && preferred !== snapshot.device?.id) {
          snapshot = await read(
            '/device',
            decodeSnapshot,
            'POST',
            { id: preferred, viewOnly: true },
            body.csrf,
            controller.signal,
          );
          if (snapshot.device?.id !== preferred || !snapshot.runtimeGeneration) throw new Error('invalid robot view');
        }
        if (!current()) return;
        applySession({ ...body, snapshot });
        scopedView.current = snapshot.device && snapshot.runtimeGeneration ? snapshot : null;
        if (body.deviceRouting) rememberTabDevice(snapshot.device?.id);
        openStream(snapshot);
      } catch {
        if (!current()) return;
        setAvailable(false);
        retry = window.setTimeout(() => void attach(), 5000);
      }
    }
    function refresh() {
      window.clearTimeout(retry);
      void attach();
    }
    refreshLink.current = refresh;
    window.addEventListener('online', refresh);
    void attach();
    return () => {
      subscribe.current = () => {};
      refreshLink.current = () => {};
      window.removeEventListener('online', refresh);
      controller.abort();
      stream?.close();
      window.clearTimeout(retry);
      window.clearTimeout(watchdog);
    };
  }, [applySession, showDevice]);
  return {
    realState,
    available,
    engineVersion,
    devices,
    setDevices,
    defaultDevice,
    setDefaultDevice,
    csrf,
    streamLost,
    applySession,
    showDevice,
    clearDevice,
    refreshSession,
    setMapVisible,
  };
}
