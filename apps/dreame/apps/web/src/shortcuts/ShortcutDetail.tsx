import { Pencil, Play, Tag, Trash2, Type } from 'lucide-react';
import type { NativeShortcutDetail } from '../../../../packages/api-contracts';
import { nativeShortcutCanStart } from '../nativeShortcutObservation';
import { ShortcutMarks } from '../ShortcutMarks';
import { ShortcutNameForm } from './ShortcutNameForm';
import { StageCard } from './StageCard';
import { ZoneChoice, ZoneSwitch } from './ShortcutZoneControls';
import type { ShortcutsModel } from './useShortcuts';

/** The selected shortcut: its name, its zone, its stages and what can be done with it. */
export function ShortcutDetail({ model, details }: { model: ShortcutsModel; details: NativeShortcutDetail }) {
  const {
    device,
    map,
    mapReady,
    csrf,
    t,
    catalogue,
    loading,
    aliases,
    aliasSync,
    aliasDraft,
    setAliasDraft,
    setAliasFailed,
    entryOf,
    aliasOf,
    marksOf,
    label,
    exclusion,
    mapMatches,
  } = model;
  return (
    <section className="native-shortcut-detail" aria-label={label(details.shortcut)} aria-busy={loading}>
      <div className="native-detail-header">
        <div>
          <h3 dir="auto">{label(details.shortcut)}</h3>
          <ShortcutMarks marks={marksOf(details.shortcut)} t={t} />
          {aliasOf(details.shortcut) && (
            <p className="info-copy">
              {t('nativeRobotName')} <bdi>{details.shortcut.name}</bdi>
            </p>
          )}
          <p className="info-copy">
            {details.mapId ? `${t('map')} · ${mapMatches ? map?.name : details.mapId}` : t('nativeMapUnknown')}
          </p>
        </div>
        {details.tasks && (
          <span className="native-stage-count">
            <bdi dir="ltr">{details.tasks.length}</bdi> {t('nativeStages')}
          </span>
        )}
      </div>
      {aliasSync?.conflicts.length ? (
        <p role="alert" className="dialog-error">
          {t('nativeAliasConflict')}
        </p>
      ) : null}
      {aliasSync?.shared && aliasSync.pending && (
        <p className="info-copy" role="status">
          {t('nativeAliasPending')}
        </p>
      )}
      {csrf &&
        aliases &&
        (aliasDraft === undefined ? (
          <button
            type="button"
            className="secondary-button native-alias-open"
            onClick={() => {
              setAliasFailed(false);
              setAliasDraft({
                text: aliasOf(details.shortcut) ?? '',
                marks: marksOf(details.shortcut),
                expected: aliases.find(entry => entry.id === details.shortcut.id) ?? null,
              });
            }}
          >
            <Tag size={15} aria-hidden="true" />
            {t(entryOf(details.shortcut) ? 'nativeAliasEdit' : 'nativeAliasAdd')}
          </button>
        ) : (
          <ShortcutNameForm model={model} details={details} draft={aliasDraft} />
        ))}
      <DetailActions model={model} details={details} />
      {nativeShortcutCanStart(details) && mapMatches && <ZoneChoice model={model} />}
      {(!mapMatches || !mapReady) && (
        <p role="status">{t(mapMatches ? 'nativeMapAwaitingVerification' : 'nativeActiveMap')}</p>
      )}
      {!nativeShortcutCanStart(details) && (
        <p role="status" className="info-copy">
          {t(
            details.startSupported === undefined && catalogue?.trialEnabled === false && catalogue.writeSupported
              ? 'nativeUpdateBridge'
              : 'nativeStartUnsupported',
          )}
        </p>
      )}
      {details.tasks ? (
        <div className="native-plan-stage-grid">
          {details.tasks.map((stage, index) => (
            <StageCard
              key={index}
              stage={stage}
              stageIndex={index}
              map={mapMatches ? map : undefined}
              device={device}
              exclusion={exclusion}
              t={t}
            />
          ))}
        </div>
      ) : (
        <p role="status">{t('nativeUnknownTasks')}</p>
      )}
    </section>
  );
}

function DetailActions({ model, details }: { model: ShortcutsModel; details: NativeShortcutDetail }) {
  const {
    t,
    catalogue,
    zoneNow,
    canRename,
    canDelete,
    canEdit,
    beginDraft,
    deleteShortcut,
    permitted,
    mapMatches,
    ask,
  } = model;
  return (
    <div className="native-detail-actions">
      {nativeShortcutCanStart(details) && (
        <button type="button" className="primary-button" disabled={!permitted} onClick={() => ask(details.shortcut.id)}>
          <Play size={16} aria-hidden="true" />
          {t('nativeStart')}
        </button>
      )}
      {nativeShortcutCanStart(details) && mapMatches && zoneNow !== 'none' && (
        <ZoneSwitch model={model} id={details.shortcut.id} />
      )}
      {catalogue?.writeSupported && (
        <>
          <button type="button" className="secondary-button" disabled={!canEdit} onClick={() => beginDraft('content')}>
            <Pencil size={16} />
            {t('nativeEdit')}
          </button>
          <button type="button" className="secondary-button" disabled={!canRename} onClick={() => beginDraft('rename')}>
            <Type size={16} />
            {t('nativeRename')}
          </button>
        </>
      )}
      {catalogue?.deleteSupported && (
        <button type="button" className="secondary-button" disabled={!canDelete} onClick={() => void deleteShortcut()}>
          <Trash2 size={16} aria-hidden="true" />
          {t('nativeDelete')}
        </button>
      )}
    </div>
  );
}
