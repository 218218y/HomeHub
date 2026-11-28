import { addressKey, privateAddress, replacementSource } from './camera-addresses.mjs';
import { readSettings, serialSettings, writeSettings } from './settings-file.mjs';

function validate(records) {
  for (const [key, entry] of Object.entries(records)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !privateAddress(entry?.desired) ||
        typeof entry.previous !== 'string' || !/^[\w.:[\]%-]{1,253}$/u.test(entry.previous) ||
        !Array.isArray(entry.channels) || !entry.channels.length || entry.channels.length > 128 ||
        new Set(entry.channels).size !== entry.channels.length ||
        entry.channels.some(name => typeof name !== 'string' || !name.length || name.length > 256 || /[\x00-\x1f]/u.test(name))) {
      throw new SyntaxError('Invalid camera address recovery journal');
    }
  }
  return records;
}

export function addressRecovery(directory) {
  const file = new URL('camera-address-recovery.json', directory);
  const write = serialSettings();
  let cached;
  function load() {
    cached ??= readSettings(file).then(validate).catch(error => { cached = null; throw error; });
    return cached;
  }
  function change(action) {
    return write(async () => {
      const records = { ...await load() };
      action(records);
      await writeSettings(file, records);
      cached = Promise.resolve(records);
    });
  }
  const finish = key => change(records => { delete records[key]; });
  return {
    load, finish,
    transaction(source, desired, previous) {
      const key = addressKey(source);
      return {
        begin: channels => change(records => {
          if (Object.hasOwn(records, key)) throw new Error('addressRecoveryPending');
          records[key] = { desired, previous, channels };
          validate(records);
        }),
        finish: () => finish(key),
      };
    },
  };
}

export async function reconcileAddress(entry, target, selected, configured, read, update) {
  if (selected !== entry.previous && selected !== entry.desired) return false;
  const state = await read();
  const replacements = [];
  for (const name of entry.channels) {
    const source = configured.get(name);
    if (!source || addressKey(source) !== addressKey(target)) return false;
    const known = selected === entry.desired ? entry.previous : entry.desired;
    const next = replacementSource(source, state[name], selected, known);
    if (!next) return false;
    if (next.changed) replacements.push([name, next.url]);
  }
  for (const [name, url] of replacements) await update(name, url).catch(() => {});
  const verified = await read();
  return entry.channels.every(name => replacementSource(configured.get(name), verified[name], selected)?.changed === false);
}

export function classifyAddressRecovery(records, configured) {
  const matched = new Map();
  let orphans = 0;
  for (const [key, entry] of Object.entries(records)) {
    const sources = entry.channels.map(name => configured.get(name));
    if (sources.some(source => !source || addressKey(source) !== key)) orphans++;
    else matched.set(key, sources[0]);
  }
  return { matched, orphans };
}
