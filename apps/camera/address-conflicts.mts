import { isIPv4 } from 'node:net';

// The native worker reports a second device that answers at a camera's address.
// Only the household can fix that in its router, so the report is kept long
// enough to be read in the service check and expires once it stops recurring.
const keptMs = 60 * 60 * 1000;

export function createAddressConflicts({ now = Date.now, capacity = 64 } = {}) {
  const found = new Map<string, { other: string; at: number }>();
  return {
    note(value: { host?: unknown; other?: unknown } | null | undefined) {
      const { host, other } = value ?? {};
      if (
        typeof host !== 'string' ||
        !isIPv4(host) ||
        typeof other !== 'string' ||
        !/^[a-f0-9]{2}(?::[a-f0-9]{2}){5}$/.test(other)
      )
        return false;
      found.delete(host);
      found.set(host, { other, at: now() });
      while (found.size > capacity) found.delete(found.keys().next().value!);
      return true;
    },
    list() {
      for (const [host, { at }] of found) if (now() - at > keptMs) found.delete(host);
      return [...found].map(([host, { other, at }]) => ({ host, other, at: new Date(at).toISOString() }));
    },
  };
}

export const addressConflicts = createAddressConflicts();

// Diagnostics arrive in arbitrary pieces and only complete lines are read.
export function conflictLines(conflicts = addressConflicts) {
  let rest = '';
  return (bytes: Buffer) => {
    const lines = (rest + bytes.toString('latin1')).split('\n');
    rest = lines.pop()!.slice(-512);
    for (const line of lines) {
      if (!line.startsWith('{"addressConflict"')) continue;
      try {
        conflicts.note(JSON.parse(line).addressConflict);
      } catch {
        /* Not a report. */
      }
    }
  };
}
