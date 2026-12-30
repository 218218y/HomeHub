import { Play } from 'lucide-react';
import { Modal } from '../Modal';
import { nativeShortcutCanStart } from '../nativeShortcutObservation';
import { zoneBlocks, zoneNeedsUpdate } from '../nativeShortcutZone';
import { ShortcutMapPreview } from '../ShortcutMapPreview';
import { ShortcutMarks } from '../ShortcutMarks';
import { ZoneRemoval, ZoneSwitch, zoneNotice } from './ShortcutZoneControls';
import { roomName } from './StageCard';
import type { ShortcutsModel } from './useShortcuts';

/** Every start is approved here, after a fresh read of what will run. */
export function StartConfirmation({
  model,
  asked,
}: {
  model: ShortcutsModel;
  asked: NonNullable<ShortcutsModel['asked']>;
}) {
  const {
    device,
    map,
    mapReady,
    canYield,
    snapshot,
    t,
    catalogue,
    loading,
    problem,
    aliasOf,
    marksOf,
    label,
    zoneNow,
    zone,
    startable,
    exclusion,
    waitingForLedger,
    permitted,
    setConfirming,
    mapMatches,
    asksToSkipZone,
    askedDetails,
    confirmStart,
  } = model;
  const previewOnly = askedDetails && !nativeShortcutCanStart(askedDetails);
  return (
    <Modal
      title={t(previewOnly ? 'nativeTitle' : 'nativeStartTitle')}
      closeLabel={t('close')}
      close={() => setConfirming(undefined)}
      className="shortcut-confirm"
    >
      <div className="shortcut-confirm-name">
        <strong dir="auto">{label(asked)}</strong>
        <ShortcutMarks marks={marksOf(asked)} t={t} />
        {aliasOf(asked) && (
          <span className="info-copy">
            {t('nativeRobotName')} <bdi>{asked.name}</bdi>
          </span>
        )}
      </div>
      {loading && <p role="status">{t('loading')}</p>}
      {problem && (
        <p role="alert" className="dialog-error">
          {t(problem)}
        </p>
      )}
      {askedDetails && (!mapMatches || !mapReady) && (
        <p role="status">{t(mapMatches ? 'nativeMapAwaitingVerification' : 'nativeActiveMap')}</p>
      )}
      {previewOnly && <p role="status">{t('nativeStartUnsupported')}</p>}
      {askedDetails && nativeShortcutCanStart(askedDetails) && mapMatches && (
        <div className="shortcut-confirm-zone" data-state={zoneNow}>
          {zoneNow !== 'none' && (
            <div className="shortcut-confirm-zone-actions">
              <ZoneSwitch model={model} id={askedDetails.shortcut.id} />
              <ZoneRemoval model={model} />
            </div>
          )}
          <p role="status">
            {waitingForLedger
              ? t('mapHoldCoordinationReconnect')
              : zoneNotice(zoneNow, zone, zoneNeedsUpdate(snapshot), t, false)}
            {asksToSkipZone && <strong> {t('nativeZoneSkipConfirm')}</strong>}
          </p>
        </div>
      )}
      {askedDetails?.tasks?.map((stage, index) => (
        <article key={index} className="shortcut-confirm-stage">
          <ShortcutMapPreview
            map={mapMatches ? map : undefined}
            deviceId={device}
            rooms={stage.map(task => task.roomId)}
            exclusion={exclusion}
            t={t}
          />
          <div>
            <h4>
              {t('nativeStage')} {index + 1}
            </h4>
            <ul>
              {stage.map(task => (
                <li key={task.roomId}>
                  <bdi>{roomName(mapMatches ? map : undefined, task.roomId, t)}</bdi>{' '}
                  <small>
                    {t(task.mode)} · <bdi dir="ltr">×{task.passes}</bdi>
                  </small>
                </li>
              ))}
            </ul>
          </div>
        </article>
      ))}
      {askedDetails && canYield && startable && !waitingForLedger && (
        <p role="status" className="native-save-confirm">
          {t('nativeDryingFirst')}
        </p>
      )}
      {askedDetails &&
        !previewOnly &&
        mapReady &&
        !startable &&
        !zoneBlocks(zoneNow) &&
        zoneNow !== 'busy' &&
        !waitingForLedger && (
          <p role="status" className="info-copy">
            {t('nativeRobotBusy')}
          </p>
        )}
      {catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
      <div className="shortcut-confirm-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(undefined)}>
          {t('cancelEdit')}
        </button>
        {previewOnly ? (
          catalogue?.writeSupported && (
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                setConfirming(undefined);
                model.openEditor();
              }}
            >
              {t('nativeEditShortcuts')}
            </button>
          )
        ) : (
          <button
            type="button"
            className="primary-button"
            disabled={!permitted || askedDetails === undefined}
            onClick={confirmStart}
          >
            <Play size={16} aria-hidden="true" />
            {t(asksToSkipZone ? 'nativeStartWithoutZone' : canYield ? 'nativeStopDryingStart' : 'nativeStartAction')}
          </button>
        )}
      </div>
    </Modal>
  );
}
