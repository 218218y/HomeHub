import { useEffect, useState } from 'react';
import type { ShortcutAlias, ShortcutMark } from '../../../../packages/api-contracts';
import { decodeShortcutAliases, decodeShortcutAliasReport } from '../../../../packages/api-contracts/decode';
import { ApiError, read } from '../api';

/** The nicknames and icons that the home gave to the robot's shortcuts. */
export function useShortcutNames({ device, online, csrf }: { device: string; online: boolean; csrf?: string }) {
  const [aliases, setAliases] = useState<ShortcutAlias[]>();
  const [aliasSync, setAliasSync] = useState<{ conflicts: number[]; pending: boolean; shared: boolean }>();
  const [aliasDraft, setAliasDraft] = useState<{
    text: string;
    marks: ShortcutMark[];
    expected: ShortcutAlias | null;
  }>();
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasFailed, setAliasFailed] = useState(false);
  const aliasEndpoint = `/devices/${encodeURIComponent(device)}/shortcut-aliases`;

  useEffect(() => {
    if (!online || aliasBusy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      read(aliasEndpoint + '?shared=true', decodeShortcutAliasReport, 'GET', undefined, undefined, controller.signal)
        .then(value => {
          if (controller.signal.aborted) return;
          setAliases(value.aliases);
          setAliasSync(value);
          timer = setTimeout(load, 5000);
        })
        // An older engine has no nicknames; the page then shows the robot's names only.
        .catch(error => {
          if (!controller.signal.aborted && !(error instanceof ApiError && error.status === 404))
            timer = setTimeout(load, 3000);
        });
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [online, aliasEndpoint, aliasBusy]);

  // A nickname belongs to the robot name it was given to: another name under the
  // same number may be a different shortcut.
  const entryOf = (item: { id: number; name: string }) =>
    aliases?.find(entry => entry.id === item.id && entry.name === item.name);
  const aliasOf = (item: { id: number; name: string }) => entryOf(item)?.alias || undefined;
  const marksOf = (item: { id: number; name: string }) => entryOf(item)?.marks ?? [];
  const label = (item: { id: number; name: string }) => aliasOf(item) ?? item.name;

  // No alias and no marks removes the entry.
  async function saveAlias(
    id: number,
    name: string,
    alias: string | null,
    marks: readonly ShortcutMark[],
    expected: ShortcutAlias | null = aliases?.find(entry => entry.id === id) ?? null,
  ): Promise<boolean> {
    if (!csrf) return false;
    setAliasBusy(true);
    setAliasFailed(false);
    try {
      setAliases(
        await read(
          aliasEndpoint,
          decodeShortcutAliases,
          'POST',
          { id, name, alias, marks, expected: { value: expected } },
          csrf,
        ),
      );
      return true;
    } catch {
      setAliasFailed(true);
      return false;
    } finally {
      setAliasBusy(false);
    }
  }

  return {
    aliases,
    aliasSync,
    aliasDraft,
    setAliasDraft,
    aliasBusy,
    aliasFailed,
    setAliasFailed,
    entryOf,
    aliasOf,
    marksOf,
    label,
    saveAlias,
  };
}
