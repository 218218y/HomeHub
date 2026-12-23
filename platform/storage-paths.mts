/** Windows-portable relative names, shared by sealed trees and backup archives.
 * This is a lexical contract, not a replacement for filesystem link checks.
 */
const reservedDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
export function storageSegment(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 255 &&
    !/[. ]$|[<>:"/\\|?*\x00-\x1f]/.test(name) &&
    !reservedDevice.test(name)
  );
}
export function storageParts(name: unknown): string[] {
  if (typeof name !== 'string') throw new Error('Invalid storage path');
  const parts = name.split('/');
  if (!parts.every(storageSegment)) throw new Error('Invalid storage path');
  return parts;
}

/** Reject aliases even on a case-sensitive build host. Preserve original spelling. */
export function uniqueStorageName(names: Set<string>, name: string): void {
  const key = name.toUpperCase();
  if (names.has(key)) throw new Error('Conflicting storage paths');
  names.add(key);
}
