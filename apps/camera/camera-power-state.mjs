import { createHash } from 'node:crypto';
import { readSettings, serialSettings, writeSettings } from './settings-file.mjs';

export function cameraPowerKey({ did, model, xiaomiAccount }) {
  return createHash('sha256').update(JSON.stringify([did, model, xiaomiAccount ?? null])).digest('hex');
}

export function cameraPowerState(directory) {
  const file = new URL('camera-power-state.json', directory);
  const serialize = serialSettings();
  let records, loading;
  let invalid = false;

  function load() {
    loading ??= readSettings(file).then(value => {
      if (Object.entries(value).some(([key, state]) => !/^[a-f0-9]{64}$/.test(key) ||
          !['off', 'verify'].includes(state))) throw new Error('Invalid camera power state');
      records = value;
    }).catch(() => { invalid = true; });
    return loading;
  }

  return {
    load,
    get(key) { return invalid || !records ? 'verify' : records[key]; },
    set(key, state) {
      return serialize(async () => {
        await load();
        if (invalid) throw new Error('Camera power journal is unavailable');
        if (records[key] === state) return;
        const updated = { ...records };
        if (state === undefined) delete updated[key];
        else updated[key] = state;
        await writeSettings(file, updated);
        records = updated;
      });
    },
  };
}
