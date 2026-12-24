import { createHash } from 'node:crypto';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';

export function cameraPowerKey({ did, model, xiaomiAccount }) {
  return createHash('sha256')
    .update(JSON.stringify([did, model, xiaomiAccount ?? null]))
    .digest('hex');
}

const isKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);

export function cameraPowerState(directory) {
  const file = new URL('camera-power-state.json', directory);
  // Written by Platform when data was restored without this computer's own journal.
  // Until a camera is listed here as read back, the lack of a record proves nothing.
  const unverifiedFile = new URL('camera-power-unverified.json', directory);
  const serialize = serialSettings();
  let records, observed, loading;
  let invalid = false;

  function load() {
    loading ??= Promise.all([readSettings(file), readSettings(unverifiedFile)])
      .then(([value, restored]) => {
        if (Object.entries(value).some(([key, state]) => !isKey(key) || !['off', 'verify'].includes(state)))
          throw new Error('Invalid camera power state');
        const fields = Object.keys(restored);
        if (
          fields.length &&
          (fields.length !== 1 || !Array.isArray(restored.observed) || !restored.observed.every(isKey))
        )
          throw new Error('Invalid camera power state');
        records = value;
        observed = fields.length ? new Set(restored.observed) : null;
      })
      .catch(() => {
        invalid = true;
      });
    return loading;
  }

  return {
    load,
    get(key) {
      if (invalid || !records) return 'verify';
      return records[key] ?? (observed && !observed.has(key) ? 'verify' : undefined);
    },
    set(key, state) {
      return serialize(async () => {
        await load();
        if (invalid) throw new Error('Camera power journal is unavailable');
        if (records[key] !== state) {
          const updated = { ...records };
          if (state === undefined) delete updated[key];
          else updated[key] = state;
          await writeSettings(file, updated);
          records = updated;
        }
        // Recorded last: a crash before this point leaves the camera unverified.
        if (observed && state !== 'verify' && !observed.has(key)) {
          const updated = new Set(observed).add(key);
          await writeSettings(unverifiedFile, { observed: [...updated] });
          observed = updated;
        }
      });
    },
  };
}
