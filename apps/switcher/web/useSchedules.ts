import { useCallback, useEffect, useState } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { api, plan, result, type Device, type Plan } from './contracts.ts';
import { endpoint, resultText } from './format.ts';

export type Reading = { plan?: Plan; error?: string };
export const old = (plan: Plan) => Date.now() - plan.read_at * 1000 > 180_000;

/**
 * The schedules of the devices, as each device keeps them. The service answers at once with what it read last, and
 * whatever is older than three minutes is read again from the device. A change is followed by a new reading.
 */
export function useSchedules(devices: Device[], connected: boolean, operation: ReturnType<typeof useOperation>) {
  const [readings, setReadings] = useState<Record<string, Reading>>({});
  const [reading, setReading] = useState(false);
  const ids = devices.map(device => device.id).join(',');
  const { setNotice } = operation;

  const read = useCallback(async (id: string, live: boolean, signal?: AbortSignal) => {
    const ask = (cached: boolean) => api(`devices/${id}/schedules?cached=${cached}`, plan, 'GET', undefined, signal);
    const keep = (next: Reading) => {
      if (!signal?.aborted) setReadings(known => ({ ...known, [id]: next }));
    };
    try {
      let value = await ask(!live);
      keep({ plan: value });
      if (!live && old(value)) keep({ plan: (value = await ask(false)) });
    } catch (cause) {
      // The last list stays in sight beside the reason that a newer one is missing.
      const error = cause instanceof Error ? cause.message : 'קריאת התזמונים נכשלה.';
      if (!signal?.aborted) setReadings(known => ({ ...known, [id]: { ...known[id], error } }));
      return error;
    }
  }, []);
  const readAll = useCallback(
    async (live: boolean, signal?: AbortSignal) => {
      setReading(true);
      const errors = await Promise.all(
        ids
          .split(',')
          .filter(Boolean)
          .map(id => read(id, live, signal)),
      );
      if (signal?.aborted) return;
      setReading(false);
      const error = errors.find(Boolean);
      // On opening, the reason stands beside the list of the device. Whoever asked for a reading is told.
      if (live && error) setNotice(error, true);
    },
    [ids, read, setNotice],
  );
  useEffect(() => {
    if (!connected) return;
    const stop = new AbortController();
    void readAll(false, stop.signal);
    return () => stop.abort();
  }, [connected, readAll]);

  /** Returns whether the device confirmed the change. */
  async function change(device: Device, slot: string, method: string, body: unknown) {
    const reply = await operation.perform(
      async () => {
        try {
          return await api(endpoint(device, 'schedules') + slot, result, method, body);
        } finally {
          await read(device.id, true);
        }
      },
      resultText,
      answer => answer.result !== 'verified',
    );
    return reply?.result === 'verified';
  }
  return { readings, reading, refresh: () => void readAll(true), change };
}
