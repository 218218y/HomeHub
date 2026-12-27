import { useRef, useState, type RefObject } from 'react';
import type { Ask } from '../../../../../../shared/ui/react/useConfirmation.tsx';
import type { NativeShortcutDetail, NativeShortcutEdit } from '../../../../packages/api-contracts';
import { decodeNativeShortcutWrite } from '../../../../packages/api-contracts/decode';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError, read } from '../api';
import { shortcutDraft, type NativeDraft } from '../nativeShortcutDraft';
import type { NativeShortcutsProps } from './types';
import type { useShortcutCatalogue } from './useShortcutCatalogue';
import type { useShortcutNames } from './useShortcutNames';

/** Creating, renaming, changing and deleting a shortcut on the robot. One write runs at a time. */
export function useShortcutEditing({
  endpoint,
  csrf,
  map,
  mapReady,
  canStart,
  t,
  agree,
  reads,
  names,
  details,
  mapMatches,
  starting,
  activeStart,
}: Pick<NativeShortcutsProps, 'csrf' | 'map' | 'mapReady' | 'canStart' | 't'> & {
  agree: Ask;
  endpoint: string;
  reads: ReturnType<typeof useShortcutCatalogue>;
  names: ReturnType<typeof useShortcutNames>;
  details?: NativeShortcutDetail;
  mapMatches: boolean;
  starting: boolean;
  activeStart: RefObject<boolean>;
}) {
  const { selection, setSelection, catalogue, setSelected, loading, problem, activeRead, refresh } = reads;
  const { entryOf, saveAlias } = names;
  const [draft, setDraft] = useState<NativeDraft>();
  const [writing, setWriting] = useState(false);
  const [writeNotice, setWriteNotice] = useState<TextKey>();
  const activeWrite = useRef(false);
  const canWrite =
    !!csrf &&
    mapReady &&
    !!map?.revision &&
    catalogue?.writeSupported === true &&
    !catalogue.writePending &&
    catalogue.status === 'online' &&
    !catalogue.startBlocked &&
    catalogue.shortcuts.every(item => item.activity === 'idle') &&
    !loading &&
    !problem &&
    canStart &&
    !starting &&
    !writing;
  const canRename = canWrite && mapMatches && !!details && details.shortcut.id >= 26 && details.shortcut.id <= 128;
  const canDelete = canRename && catalogue?.deleteSupported === true;
  const canEdit = canRename && !!details?.tasks && details.tasks.length <= 6;
  const canCreate = canWrite && !!catalogue?.catalogueRevision && catalogue.shortcuts.length < 10;
  const draftStale =
    !!draft &&
    !loading &&
    !problem &&
    (draft.kind === 'create'
      ? draft.catalogueRevision !== catalogue?.catalogueRevision
      : draft.detail?.revision !== details?.revision || draft.detail?.shortcut.id !== details?.shortcut.id);

  function beginDraft(kind: NativeDraft['kind']) {
    if (!map || !catalogue || !(kind === 'create' ? canCreate : kind === 'rename' ? canRename : canEdit)) return;
    setWriteNotice(undefined);
    setDraft(shortcutDraft(kind, map, catalogue, details));
  }

  // The page goes on while the question is open. The deletion that was agreed to is sent only when the
  // newest render would ask for exactly the same one.
  const deletion: NativeShortcutEdit | undefined =
    canDelete && details && map?.revision
      ? {
          operation: 'delete',
          id: details.shortcut.id,
          revision: details.revision,
          mapId: map.id,
          mapRevision: map.revision,
        }
      : undefined;
  const newest = useRef({ deletion, save });
  newest.current = { deletion, save };
  async function deleteShortcut() {
    if (!deletion || !details || !(await agree(`${t('nativeDeleteConfirm')}\n${details.shortcut.name}`))) return;
    if (JSON.stringify(newest.current.deletion) === JSON.stringify(deletion)) await newest.current.save(deletion);
    else setWriteNotice('nativeSaveRejected');
  }

  async function save(edit: NativeShortcutEdit) {
    if (
      (edit.operation === 'delete' && !canDelete) ||
      !csrf ||
      activeWrite.current ||
      activeStart.current ||
      activeRead.current ||
      document.hidden ||
      (edit.operation !== 'reconcile' && (!canWrite || draftStale))
    )
      return;
    activeWrite.current = true;
    setWriting(true);
    setWriteNotice(undefined);
    let next = selection;
    const named =
      edit.operation === 'rename' || edit.operation === 'delete'
        ? catalogue?.shortcuts.find(item => item.id === edit.id)
        : undefined;
    const entry = named && entryOf(named);
    try {
      const result = await read(endpoint, decodeNativeShortcutWrite, 'POST', edit, csrf);
      if (result.status === 'verified') {
        next = result.deleted === true ? undefined : result.id;
        setSelection(next);
        setSelected(undefined);
        setDraft(undefined);
        setWriteNotice(result.deleted === true ? 'nativeDeleted' : 'nativeSaved');
        // The nickname and icons follow a rename made here and go with a deleted shortcut.
        if (entry && edit.operation === 'rename')
          await saveAlias(edit.id, edit.name, entry.alias || null, entry.marks ?? []);
        if (entry && edit.operation === 'delete') await saveAlias(edit.id, entry.name, null, []);
      } else {
        setDraft(undefined);
        setWriteNotice('nativeWritePending');
      }
    } catch (error) {
      // Only an answer that proves nothing was sent is a rejection. Any other failure may have
      // reached the robot, and the saved catalogue is read back before anything is claimed.
      if (error instanceof ApiError && error.notSent) {
        setWriteNotice(error.status === 403 ? (error.message as TextKey) : 'nativeSaveRejected');
      } else {
        setDraft(undefined);
        setWriteNotice('nativeSaveUncertain');
      }
    } finally {
      activeWrite.current = false;
      setWriting(false);
      await refresh(next);
    }
  }

  return {
    draft,
    setDraft,
    draftStale,
    writing,
    writeNotice,
    activeWrite,
    canWrite,
    canRename,
    canDelete,
    canEdit,
    canCreate,
    beginDraft,
    deleteShortcut,
    save,
  };
}
