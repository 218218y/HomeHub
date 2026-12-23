/** Latest unresolved manual-command warning per device, independent of history. */
export function updateCommandWarning(
  previous: ReadonlyMap<string, string>,
  device: string,
  warning?: string,
): ReadonlyMap<string, string> {
  if (previous.get(device) === warning) return previous;
  const next = new Map(previous);
  if (warning === undefined) next.delete(device);
  else next.set(device, warning);
  return next;
}
