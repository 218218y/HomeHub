import { useCallback, useEffect, useState } from 'react';
import { emptySnapshot, type Device, type Snapshot } from '../../../packages/api-contracts';
import { decodeBootstrap, decodeSnapshot, type Bootstrap } from '../../../packages/api-contracts/decode';
import { prefix, read } from './api';

export function useDreameSession() {
  const [realState, setRealState] = useState<Snapshot>(emptySnapshot);
  const [available, setAvailable] = useState(true);
  const [engineVersion, setEngineVersion] = useState<string>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [csrf, setCsrf] = useState('');
  const [streamLost, setStreamLost] = useState(false);

  const applySession = useCallback((session: Bootstrap) => {
    setCsrf(session.csrf);
    setEngineVersion(session.engineVersion);
    setRealState(session.snapshot);
    setDevices(session.devices);
    setAvailable(true);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let stream: EventSource | undefined;
    let retry: number | undefined;
    let watchdog: number | undefined;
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
    async function attach() {
      try {
        const body = await read('/session', decodeBootstrap, 'GET', undefined, undefined, controller.signal);
        if (controller.signal.aborted) return;
        applySession(body);
        const connection = new EventSource(prefix + '/events');
        stream = connection;
        keepAlive();
        connection.addEventListener?.('heartbeat', () => {
          if (stream === connection) keepAlive();
        });
        connection.onmessage = event => {
          if (stream !== connection) return;
          try {
            const next = decodeSnapshot(JSON.parse(event.data));
            setRealState(next);
            if (next.devices) setDevices(next.devices);
            setStreamLost(false);
            keepAlive();
          } catch { reconnect(); }
        };
        connection.onerror = () => { if (stream === connection) reconnect(); };
      } catch {
        if (controller.signal.aborted) return;
        setAvailable(false);
        retry = window.setTimeout(() => void attach(), 5000);
      }
    }
    void attach();
    return () => {
      controller.abort(); stream?.close(); window.clearTimeout(retry); window.clearTimeout(watchdog);
    };
  }, [applySession]);
  return { realState, setRealState, available, engineVersion, devices, setDevices, csrf, streamLost, applySession };
}
