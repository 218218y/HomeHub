import { useEffect, useRef, useState } from 'react';
import { api, result, type Device } from './contracts.ts';

/**
 * Asks the service to read the schedules and the automatic shutdown of devices whose details are missing or old,
 * once in 30 seconds while the page is shown. Returns whether the last reading failed.
 */
export function useDeviceDetails(devices: Device[], connected: boolean, enabled: boolean) {
  const summaryAt = useRef(-Infinity);
  const fetchingSummary = useRef(false);
  const [summaryFailed, setSummaryFailed] = useState(false);
  useEffect(() => {
    const missing = devices.some(
      device =>
        device.online &&
        !device.busy &&
        ((device.auto_shutdown && device.auto_seconds === null) ||
          (device.schedules && (!device.schedule_summary || device.schedule_summary.stale))),
    );
    if (!missing && connected) setSummaryFailed(false);
    if (!enabled || !connected || !missing) return;
    let next: number;
    function refresh() {
      window.clearTimeout(next);
      if (document.hidden) return;
      const remaining = 30000 - (performance.now() - summaryAt.current);
      if (remaining > 0 || fetchingSummary.current) {
        next = window.setTimeout(refresh, Math.max(1000, remaining));
        return;
      }
      summaryAt.current = performance.now();
      fetchingSummary.current = true;
      void api('summary', result)
        .then(
          reply => setSummaryFailed(reply.result !== 'ready'),
          () => setSummaryFailed(true),
        )
        .finally(() => {
          fetchingSummary.current = false;
        });
      next = window.setTimeout(refresh, 30000);
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(next);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [connected, devices, enabled]);
  return summaryFailed;
}
