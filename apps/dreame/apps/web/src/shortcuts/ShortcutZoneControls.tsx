import type { ReactNode } from 'react';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import type { SavedLivingKitchen } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { zoneNeedsUpdate, type ZoneStatus } from '../nativeShortcutZone';
import type { ShortcutsModel } from './useShortcuts';

/** The zone switch beside a shortcut in the list. */
export function ZoneButton({ model, item }: { model: ShortcutsModel; item: { id: number; name: string } }) {
  const { t, label, zoneOn, toggleZone, starting } = model;
  return (
    <button
      type="button"
      className="icon-button shortcut-zone"
      aria-pressed={zoneOn(item.id)}
      aria-label={`${t('nativeZoneToggle')}: ${label(item)}`}
      title={t('nativeZoneToggle')}
      disabled={starting}
      onClick={() => toggleZone(item.id)}
    >
      <ShieldCheck size={18} aria-hidden="true" />
    </button>
  );
}

/** The zone switch with its name, for one shortcut. */
export function ZoneSwitch({ model, id }: { model: ShortcutsModel; id: number }) {
  const { t, zoneOn, toggleZone, writing, starting } = model;
  return (
    <button
      type="button"
      className="secondary-button native-zone-toggle"
      aria-pressed={zoneOn(id)}
      disabled={starting || writing}
      onClick={() => toggleZone(id)}
    >
      <ShieldCheck size={16} aria-hidden="true" />
      {t('nativeZoneToggle')}
    </button>
  );
}

/** Offered only where the zone on the map is what keeps the shortcut from starting. */
export function ZoneRemoval({ model }: { model: ShortcutsModel }) {
  const { canYield, canStop, snapshot, t, zoneNow, removingZone, removeZone, waitingForLedger, starting } = model;
  return (
    !waitingForLedger &&
    (zoneNow === 'heldOff' || zoneNow === 'heldOther' || zoneNow === 'heldShortcut') &&
    !starting && (
      <button
        type="button"
        className="secondary-button zone-removal"
        disabled={!canStop || removingZone || (snapshot.workActive === true && !canYield)}
        onClick={() => void removeZone()}
      >
        <ShieldOff size={16} aria-hidden="true" />
        {t('planManualRemove')}
      </button>
    )
  );
}

/** Which saved zone to clean around, and what the map holds now. */
export function ZoneChoice({ model }: { model: ShortcutsModel }) {
  const { snapshot, t, preference, changePreference, chosen, zoneNow, zones, zone, waitingForLedger, starting } = model;
  return (
    <div className="native-zone-choice">
      {(zones.length > 1 || zoneNow === 'missing') && (
        <label>
          {t('nativeZoneChoose')}
          <select
            value={zone?.id ?? ''}
            disabled={!chosen.enabled || starting}
            onChange={event => changePreference({ ...preference, plan: event.target.value })}
          >
            {!zone && (
              <option value="" disabled>
                {t('nativeZoneChoose')}
              </option>
            )}
            {zones.map(entry => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="info-copy" role="status">
        {waitingForLedger ? t('mapHoldCoordinationReconnect') : zoneNotice(zoneNow, zone, zoneNeedsUpdate(snapshot), t)}
      </p>
      <ZoneRemoval model={model} />
    </div>
  );
}

// `asksLater` adds that a start will ask; the approval dialog is itself that question.
export function zoneNotice(
  status: ZoneStatus,
  zone: SavedLivingKitchen | undefined,
  needsUpdate: boolean,
  t: (key: TextKey) => string,
  asksLater = true,
): ReactNode {
  switch (status) {
    case 'ready':
      return (
        <>
          {t('nativeZoneOn')} <bdi dir="auto">{zone?.name}</bdi>
        </>
      );
    case 'off':
      return t('nativeZoneOff');
    case 'covered':
      return t('nativeZonePermanent');
    case 'held':
      return t('nativeZoneHeld');
    case 'heldOff':
      return t('nativeZoneHeldOff');
    case 'heldOther':
      return t('nativeZoneHeldOther');
    case 'heldShortcut':
      return t('nativeZoneHeldShortcut');
    case 'heldChanging':
      return t('nativeZoneHeldChanging');
    case 'none':
      return t('nativeZoneNoShortcut');
    case 'loading':
      return t('nativeZoneLoading');
    case 'error':
      return t('nativeZoneReadFailed');
    case 'missing':
      return t('nativeZoneMissing');
    case 'busy':
      return t('nativeZoneBusy');
    case 'unavailable':
      return `${t(needsUpdate ? 'mapHoldExecutorUpdate' : 'mapHoldUnavailable')}${asksLater ? ` ${t('nativeZoneAsksFirst')}` : ''}`;
  }
}
