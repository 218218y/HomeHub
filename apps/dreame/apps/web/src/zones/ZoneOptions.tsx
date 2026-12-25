import { MapPinOff, PencilLine, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import type { SavedLivingKitchen } from '../../../../packages/api-contracts';
import { zoneCovered } from '../nativeShortcutZone';
import type { PlanZonesModel } from './usePlanZones';

/** The saved zones: which one the row acts on, and editing, deleting or adding one. */
export function ZoneOptions({ model, id }: { model: PlanZonesModel; id: string }) {
  const { t, saved, locked, choose } = model;
  return (
    <div id={id} className="zone-options">
      {saved?.length ? (
        <ul className="plan-quick-list">
          {saved.map(entry => (
            <ZoneTile key={entry.id} model={model} entry={entry} group={id} />
          ))}
        </ul>
      ) : (
        saved && <p className="info-copy">{t('zoneInstructions')}</p>
      )}
      <button type="button" className="secondary-button zone-new" disabled={locked} onClick={() => choose()}>
        <Plus size={17} />
        {t('zoneNew')}
      </button>
    </div>
  );
}

function ZoneTile({ model, entry, group }: { model: PlanZonesModel; entry: SavedLivingKitchen; group: string }) {
  const {
    t,
    map,
    runState,
    sharedHold,
    held,
    locked,
    owner,
    usable,
    current,
    applied,
    preference,
    changePreference,
    canChooseArea,
    selectedArea,
    chooseArea,
    choose,
    changeDefinition,
  } = model;
  const covered = !!map && zoneCovered(entry, map);
  const owns = owner(entry);
  const restriction = owns
    ? runState?.restriction === 'active'
      ? 'planRestrictionOn'
      : 'planRestrictionUnknown'
    : covered && sharedHold === 'held'
      ? 'planRestrictionOn'
      : covered && !sharedHold
        ? 'planRestrictionPermanent'
        : 'planRestrictionOff';
  const editDisabled = locked || owns || Boolean(sharedHold);
  return (
    <li className="plan-shortcut-tile">
      <div className="plan-tile-title">
        <label className="zone-choice">
          <input
            type="radio"
            name={group}
            checked={current?.id === entry.id}
            disabled={applied || held}
            onChange={() => changePreference({ ...preference, plan: entry.id })}
          />
          <strong dir="auto">{entry.name}</strong>
        </label>
        <button
          type="button"
          className="icon-button"
          disabled={editDisabled}
          aria-label={`${t('zoneEdit')} ${entry.name}`}
          onClick={() => choose(entry)}
        >
          <PencilLine size={16} />
        </button>
        <button
          type="button"
          className="icon-button"
          disabled={editDisabled}
          aria-label={`${t('zoneDelete')} ${entry.name}`}
          onClick={() => {
            if (window.confirm(`${t('zoneDelete')} ${entry.name}?`))
              void changeDefinition({ action: 'remove', id: entry.id, expected: entry });
          }}
        >
          <Trash2 size={15} />
        </button>
      </div>
      <div
        className="plan-restriction-state"
        data-state={owns || (covered && sharedHold === 'held') ? 'active' : 'inactive'}
        role="status"
      >
        <MapPinOff size={16} />
        {t(restriction)}
      </div>
      {(canChooseArea || selectedArea?.id === entry.id) && (
        <button
          type="button"
          className="secondary-button"
          aria-pressed={selectedArea?.id === entry.id}
          disabled={selectedArea?.id !== entry.id && (locked || !canChooseArea || !usable.includes(entry))}
          onClick={() => chooseArea(selectedArea?.id === entry.id ? undefined : entry)}
        >
          <ShieldCheck size={16} />
          {t('zoneIncludeInPlan')}
        </button>
      )}
    </li>
  );
}
