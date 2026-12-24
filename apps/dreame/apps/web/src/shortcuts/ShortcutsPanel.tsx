import { Pencil, Play, RefreshCw } from 'lucide-react';
import { ShortcutMarks } from '../ShortcutMarks';
import { ZoneButton } from './ShortcutZoneControls';
import { UnresolvedRun } from './UnresolvedRun';
import type { ShortcutsModel } from './useShortcuts';

/** The shortcuts as buttons that start them. */
export function ShortcutsPanel({ model, id }: { model: ShortcutsModel; id: string }) {
  const {
    t,
    selection,
    catalogue,
    loading,
    problem,
    refresh,
    marksOf,
    label,
    zonesExist,
    draft,
    writing,
    receipt,
    receiptReason,
    editorOpen,
    starting,
    ask,
    openEditor,
  } = model;
  return (
    <div id={id} className="shortcuts-panel">
      {loading && !catalogue && <p role="status">{t('loading')}</p>}
      {problem && !editorOpen && (
        <p role="alert" className="dialog-error">
          {t(problem)}
        </p>
      )}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && (
        <p role="status" className="info-copy">
          {t('nativeEmpty')}
        </p>
      )}
      {!!catalogue?.shortcuts.length && (
        <ul className="shortcut-run-list">
          {catalogue.shortcuts.map(item => (
            <li key={item.id}>
              <button
                type="button"
                className="secondary-button shortcut-run"
                disabled={writing || starting || !!draft}
                onClick={() => ask(item.id)}
              >
                <Play size={15} aria-hidden="true" />
                <span className="native-card-copy">
                  <strong dir="auto">{label(item)}</strong>
                  {item.activity !== 'idle' && (
                    <small>{t(item.activity === 'running' ? 'nativeRunning' : 'nativeUnknownActivity')}</small>
                  )}
                  <ShortcutMarks marks={marksOf(item)} t={t} />
                </span>
              </button>
              {zonesExist && <ZoneButton model={model} item={item} />}
            </li>
          ))}
        </ul>
      )}
      {!editorOpen && <UnresolvedRun model={model} />}
      {!editorOpen && receipt && (
        <p role="status">
          {t(receipt)}
          {receiptReason && ` ${t(receiptReason)}`}
        </p>
      )}
      <div className="shortcuts-footer">
        <button type="button" className="secondary-button" onClick={openEditor}>
          <Pencil size={16} aria-hidden="true" />
          {t('nativeEditShortcuts')}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={t('nativeRefresh')}
          title={t('nativeRefresh')}
          disabled={loading || writing || starting}
          onClick={() => void refresh(selection)}
        >
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
