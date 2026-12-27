import { useEffect, useRef, useState } from 'react';
import { zoneNeedsDecision } from '../nativeShortcutZone';
import { useQuestion } from '../useQuestion';
import type { NativeShortcutsProps } from './types';
import { useShortcutCatalogue } from './useShortcutCatalogue';
import { useShortcutEditing } from './useShortcutEditing';
import { useShortcutNames } from './useShortcutNames';
import { useShortcutStart } from './useShortcutStart';
import { useShortcutZone } from './useShortcutZone';

/** Everything the shortcuts screen shows and does. Each part keeps its own state; this joins them. */
export function useShortcuts(props: NativeShortcutsProps) {
  const { device, map, mapReady, csrf, snapshot, t } = props;
  const { ask: agree, confirmation } = useQuestion(t);
  const [expanded, setExpanded] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  // The shortcut whose start is waiting for the person's approval.
  const [confirming, setConfirming] = useState<number>();
  const activeStart = useRef(false);
  const [starting, setStarting] = useState(false);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;
  const visible = expanded || editorOpen || confirming !== undefined || starting;
  const online = snapshot.connection === 'online';
  const reads = useShortcutCatalogue(endpoint, online);
  const { selection, setSelection, catalogue, selected, setSelected, setLoading, activeRead, refresh } = reads;
  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  const names = useShortcutNames({ device, online, csrf });
  const { setAliasDraft } = names;
  const zones = useShortcutZone({ ...props, visible, selection, details, mapMatches, activeStart });
  const editing = useShortcutEditing({
    ...props,
    agree,
    endpoint,
    reads,
    names,
    details,
    mapMatches,
    starting,
    activeStart,
  });
  const { draft, setDraft, activeWrite } = editing;
  const start = useShortcutStart({
    ...props,
    agree,
    reads,
    zones,
    editing,
    details,
    starting,
    setStarting,
    activeStart,
  });
  const { setReceipt, setReceiptReason, startFlight, waitingForLedger, runShortcut } = start;
  const { startable, zoneNow } = zones;

  useEffect(() => {
    if (!visible) return;
    const visibility = () => {
      if (document.hidden) {
        startFlight.current?.abort();
        activeRead.current?.abort();
        activeRead.current = undefined;
        setLoading(true);
      } else if (!activeRead.current) {
        if (!activeWrite.current && !activeStart.current) void refresh(selection);
      }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [visible, selection, refresh, setLoading, startFlight, activeRead, activeWrite]);

  function select(id: number) {
    if (selection === id || activeRead.current || activeWrite.current || activeStart.current || draft) return;
    setSelected(undefined);
    setSelection(id);
    setAliasDraft(undefined);
    void refresh(id);
  }

  // Every start goes through this dialog, with a fresh read of what will run.
  function ask(id: number) {
    if (activeWrite.current || activeStart.current || draft) return;
    if (selection !== id) {
      setSelected(undefined);
      setSelection(id);
      setAliasDraft(undefined);
    }
    setReceipt(undefined);
    setReceiptReason(undefined);
    setConfirming(id);
    void refresh(id);
  }

  function confirmStart() {
    setConfirming(undefined);
    void runShortcut('start');
  }

  function toggleExpanded() {
    if (!expanded && !activeRead.current && !catalogue) void refresh(selection);
    setExpanded(value => !value);
  }

  function openEditor() {
    setEditorOpen(true);
    void refresh(selection);
  }

  function close() {
    if (activeWrite.current || activeStart.current) return;
    setDraft(undefined);
    setAliasDraft(undefined);
    activeRead.current?.abort();
    activeRead.current = undefined;
    setEditorOpen(false);
    setLoading(false);
  }

  // Going on without the zone is offered only when the start itself is possible.
  const asksToSkipZone = !waitingForLedger && mapReady && mapMatches && startable && zoneNeedsDecision(zoneNow);
  const asked = confirming === undefined ? undefined : catalogue?.shortcuts.find(item => item.id === confirming);
  const askedDetails = asked && details?.shortcut.id === asked.id ? details : undefined;

  return {
    ...props,
    ...reads,
    ...names,
    ...zones,
    ...editing,
    ...start,
    expanded,
    editorOpen,
    confirmation,
    setConfirming,
    starting,
    details,
    mapMatches,
    asksToSkipZone,
    asked,
    askedDetails,
    select,
    ask,
    confirmStart,
    toggleExpanded,
    openEditor,
    close,
  };
}
export type ShortcutsModel = ReturnType<typeof useShortcuts>;
