import { useCallback, useEffect, useRef, useState } from 'react';
import type { NativeShortcutDetail, NativeShortcutList } from '../../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts } from '../../../../packages/api-contracts/decode';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError, read } from '../api';
import { nativeShortcutObservationMatches } from '../nativeShortcutObservation';

/** The robot's shortcuts and the selected one, as the last read found them. One read runs at a time. */
export function useShortcutCatalogue(endpoint: string, online: boolean) {
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const activeRead = useRef<AbortController | undefined>(undefined);

  useEffect(
    () => () => {
      const read = activeRead.current;
      activeRead.current = undefined;
      read?.abort();
    },
    [endpoint],
  );

  const refresh = useCallback(
    async (id: number | undefined): Promise<boolean> => {
      activeRead.current?.abort();
      const controller = new AbortController();
      activeRead.current = controller;
      setLoading(true);
      setProblem(undefined);
      try {
        const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, controller.signal);
        if (controller.signal.aborted) return false;
        setCatalogue(list);
        if (id === undefined) return true;
        if (!list.shortcuts.some(item => item.id === id)) {
          setSelected(undefined);
          setSelection(undefined);
          return false;
        }
        const details = await read(
          `${endpoint}/${id}`,
          decodeNativeShortcut,
          'GET',
          undefined,
          undefined,
          controller.signal,
        );
        if (controller.signal.aborted) return false;
        if (!nativeShortcutObservationMatches(list, details, id)) throw Error('shortcut observation changed');
        setSelected(details);
        return true;
      } catch (error) {
        if (!controller.signal.aborted)
          setProblem(
            error instanceof ApiError && error.status === 404 && id === undefined
              ? 'nativeUpdateBridge'
              : 'nativeReadFailed',
          );
      } finally {
        if (activeRead.current === controller) {
          activeRead.current = undefined;
          if (!controller.signal.aborted) setLoading(false);
        }
      }
      return false;
    },
    [endpoint],
  );

  useEffect(() => {
    if (online && !activeRead.current) void refresh(undefined);
  }, [online, refresh]);

  return {
    selection,
    setSelection,
    catalogue,
    selected,
    setSelected,
    loading,
    setLoading,
    problem,
    activeRead,
    refresh,
  };
}
