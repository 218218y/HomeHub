import { ListOrdered, Plus, RefreshCw } from 'lucide-react';
import { LazySection, lazyComponent } from '../LazySection';
import { Modal } from '../Modal';
import { ShortcutMarks } from '../ShortcutMarks';
import { ShortcutDetail } from './ShortcutDetail';
import { UnresolvedRun } from './UnresolvedRun';
import type { ShortcutsModel } from './useShortcuts';

const NativeShortcutEditor = lazyComponent(async () => (await import('../NativeShortcutEditor')).NativeShortcutEditor);

/** The window where shortcuts are created, named, changed and deleted. */
export function ShortcutManager({ model }: { model: ShortcutsModel }) {
  const {
    map,
    mapReady,
    csrf,
    canStart,
    t,
    catalogue,
    loading,
    problem,
    draft,
    setDraft,
    draftStale,
    writing,
    writeNotice,
    canWrite,
    save,
    receipt,
    receiptReason,
    details,
    close,
  } = model;
  return (
    <Modal title={t('nativeTitle')} closeLabel={t('close')} close={close} className="native-shortcuts-modal">
      {!draft && <ManagerToolbar model={model} />}
      {writing && <p role="status">{t('nativeSaving')}</p>}
      {writeNotice && (
        <p role="status" className="native-save-confirm">
          {t(writeNotice)}
        </p>
      )}
      {catalogue?.writePending && (
        <div className="native-save-confirm">
          <p>{t('nativeWritePending')}</p>
          <button
            type="button"
            className="secondary-button"
            disabled={writing || loading || !csrf}
            onClick={() => void save({ operation: 'reconcile' })}
          >
            {t('nativeReconcile')}
          </button>
        </div>
      )}
      {loading && <p role="status">{t('loading')}</p>}
      {problem && (
        <p role="alert" className="dialog-error">
          {t(problem)}
        </p>
      )}
      <UnresolvedRun model={model} />
      {!loading &&
        !problem &&
        !draft &&
        catalogue?.writeSupported &&
        !catalogue.startBlocked &&
        (!mapReady ||
          !map?.revision ||
          !canStart ||
          catalogue.shortcuts.some(item => item.activity !== 'idle') ||
          catalogue.shortcuts.length >= 10) && (
          <p role="status">
            {t(
              !mapReady || !map?.revision
                ? 'nativeMapNeeded'
                : !canStart || catalogue.shortcuts.some(item => item.activity !== 'idle')
                  ? 'nativeRobotBusy'
                  : 'nativeCatalogueFull',
            )}
          </p>
        )}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {!draft && catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && (
        <p role="status">{t('nativeEmpty')}</p>
      )}
      {!draft && !!catalogue?.shortcuts.length && <ShortcutList model={model} />}
      {draft && map && (
        <LazySection t={t}>
          <NativeShortcutEditor
            initial={draft}
            map={map}
            disabled={!canWrite}
            writing={writing}
            stale={draftStale}
            save={edit => void save(edit)}
            cancel={() => setDraft(undefined)}
            t={t}
          />
        </LazySection>
      )}
      {draft && !map && (
        <div>
          <p role="alert">{t('nativeDraftStale')}</p>
          <button type="button" className="secondary-button" disabled={writing} onClick={() => setDraft(undefined)}>
            {t('nativeCancelEdit')}
          </button>
        </div>
      )}
      {details && !draft && <ShortcutDetail model={model} details={details} />}
      {receipt && (
        <p role="status">
          {t(receipt)}
          {receiptReason && ` ${t(receiptReason)}`}
        </p>
      )}
    </Modal>
  );
}

function ManagerToolbar({ model }: { model: ShortcutsModel }) {
  const { t, selection, catalogue, loading, refresh, draft, writing, canCreate, beginDraft, starting } = model;
  return (
    <>
      <div className="native-shortcuts-toolbar">
        {catalogue?.status === 'online' && (
          <p className="info-copy">{t(catalogue.writeSupported ? 'nativeManageIntro' : 'nativeEditInApp')}</p>
        )}
        {catalogue?.writeSupported && (
          <button
            type="button"
            className="primary-button"
            disabled={!canCreate || !!draft}
            onClick={() => beginDraft('create')}
          >
            <Plus size={16} />
            {t('nativeCreate')}
          </button>
        )}
        <button
          type="button"
          className="secondary-button"
          disabled={loading || writing || starting || !!draft}
          onClick={() => void refresh(selection)}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {t('nativeRefresh')}
        </button>
      </div>
      {catalogue?.writeSupported && (
        <p className="native-count">
          {catalogue.shortcuts.length} / 10 · {t('nativeTitle')}
        </p>
      )}
    </>
  );
}

function ShortcutList({ model }: { model: ShortcutsModel }) {
  const { t, selection, catalogue, loading, aliasOf, marksOf, label, draft, writing, starting, select } = model;
  return (
    <ul className="native-shortcut-list">
      {catalogue?.shortcuts.map(item => (
        <li key={item.id}>
          <button
            type="button"
            className="secondary-button"
            aria-pressed={selection === item.id}
            disabled={loading || writing || starting || !!draft}
            onClick={() => select(item.id)}
          >
            <ListOrdered size={19} aria-hidden="true" />
            <span className="native-card-copy">
              <strong dir="auto">{label(item)}</strong>
              {aliasOf(item) && <small dir="auto">{item.name}</small>}
              <ShortcutMarks marks={marksOf(item)} t={t} />
              {item.activity !== 'idle' && (
                <small>{t(item.activity === 'running' ? 'nativeRunning' : 'nativeUnknownActivity')}</small>
              )}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
