import {
  addressKey,
  replacementSource,
  type ConfiguredSource,
  type ReadStreams,
  type UpdateStream,
} from './camera-addresses.mts';
import { addressJournal, type CameraSource } from './camera-persistence.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';

type Records = ReturnType<typeof addressJournal>;
type Entry = Records[string];

export function addressRecovery(directory: URL) {
  const file = new URL('camera-address-recovery.json', directory);
  const write = serialSettings();
  let cached: Promise<Records> | null | undefined;
  function load() {
    cached ??= readSettings(file)
      .then(addressJournal)
      .catch(error => {
        cached = null;
        throw error;
      });
    return cached;
  }
  function change(action: (records: Records) => void) {
    return write(async () => {
      const records = { ...(await load()) };
      action(records);
      await writeSettings(file, records);
      cached = Promise.resolve(records);
    });
  }
  const finish = (key: string) =>
    change(records => {
      delete records[key];
    });
  return {
    load,
    finish,
    transaction(source: CameraSource, desired: string, previous: string) {
      const key = addressKey(source);
      return {
        begin: (channels: string[]) =>
          change(records => {
            if (Object.hasOwn(records, key)) throw new Error('addressRecoveryPending');
            records[key] = { desired, previous, channels };
            addressJournal(records);
          }),
        finish: () => finish(key),
      };
    },
  };
}

export async function reconcileAddress(
  entry: Entry,
  target: CameraSource,
  selected: string,
  configured: Map<string, ConfiguredSource>,
  read: ReadStreams,
  update: UpdateStream,
) {
  if (selected !== entry.previous && selected !== entry.desired) return false;
  const state = await read();
  const replacements: [name: string, url: string][] = [];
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
  return entry.channels.every(
    name => replacementSource(configured.get(name)!, verified[name], selected)?.changed === false,
  );
}

export function classifyAddressRecovery<T extends CameraSource>(records: Records, configured: Map<string, T>) {
  const matched = new Map<string, T>();
  let orphans = 0;
  for (const [key, entry] of Object.entries(records)) {
    const sources = entry.channels.map(name => configured.get(name));
    if (sources.some(source => !source || addressKey(source) !== key)) orphans++;
    else matched.set(key, sources[0]!);
  }
  return { matched, orphans };
}
