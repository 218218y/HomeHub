import type { MapData } from '../../../../packages/api-contracts';
import { MapView } from '../MapView';
import { Modal } from '../Modal';
import type { PlanZonesModel } from './usePlanZones';

/** The window where a zone is drawn on the map, named and saved. */
export function ZoneEditor({ model }: { model: PlanZonesModel }) {
  const {
    t,
    map,
    mapReady,
    setOpen,
    busy,
    problem,
    editing,
    name,
    setName,
    bounds,
    margin,
    setMargin,
    drawing,
    setDrawing,
    clearance,
    fits,
    editLocked,
    clear,
    changeDefinition,
  } = model;
  return (
    <Modal
      title={t('zoneTitle')}
      closeLabel={t('close')}
      close={() => {
        if (!busy) setOpen(false);
      }}
      className="plan-calibration"
    >
      <p className="info-copy">{t('zoneInstructions')}</p>
      {map && (
        <form
          onSubmit={event => {
            event.preventDefault();
            if (fits && !editLocked && !drawing && name.trim())
              void changeDefinition({
                action: 'saveZone',
                revision: map.revision,
                bounds,
                marginMm: clearance,
                previous: editing?.id ?? null,
                expected: editing,
                name: name.trim(),
              });
          }}
        >
          <div className="plan-fields">
            <label>
              {t('zoneName')}
              <input
                maxLength={40}
                value={name}
                onChange={event => setName(event.target.value)}
                disabled={editLocked}
              />
            </label>
            <label>
              {t('planMargin')}
              <input
                type="number"
                min={0}
                max={65535}
                step={1}
                value={margin}
                onChange={event => setMargin(event.target.value)}
                disabled={editLocked}
              />
            </label>
          </div>
          <div className="plan-actions">
            <button
              type="button"
              className="secondary-button"
              aria-pressed={drawing}
              disabled={editLocked}
              onClick={() => setDrawing(value => !value)}
            >
              {t('planDraw')}
            </button>
            {bounds && (
              <button type="button" className="secondary-button" disabled={editLocked} onClick={clear}>
                {t('planClear')}
              </button>
            )}
          </div>
          {drawing && <p role="status">{t('planDrawHint')}</p>}
          <ZoneMap model={model} map={map} />
          <button type="submit" className="primary-button" disabled={editLocked || drawing || !fits || !name.trim()}>
            {t('zoneSave')}
          </button>
          {busy && <p role="status">{t('loading')}</p>}
          {problem && (
            <p role="alert" className="dialog-error">
              {t(problem)}
            </p>
          )}
        </form>
      )}
      {!mapReady && <p role="status">{t('mapNeedsRefresh')}</p>}
    </Modal>
  );
}

function ZoneMap({ model, map }: { model: PlanZonesModel; map: MapData }) {
  const { t, device, bounds, setBounds, drawing, setDrawing, clearance, marginValid, expanded, editLocked, clear } =
    model;
  return (
    <MapView
      map={map}
      deviceId={`plan-${device}`}
      demo={false}
      scope="zone"
      scopeLocked={editLocked}
      rooms={[]}
      toggleRoom={() => undefined}
      maps={[]}
      mapId={map.id}
      setMapId={() => undefined}
      canEdit={false}
      canSave={false}
      saveEdit={async () => undefined}
      t={t}
      planArea={{
        exclusion: expanded ?? bounds,
        resize:
          !editLocked && !drawing && bounds
            ? {
                bounds,
                limits: marginValid
                  ? [
                      map.bounds[0] + clearance,
                      map.bounds[1] + clearance,
                      map.bounds[2] - clearance,
                      map.bounds[3] - clearance,
                    ]
                  : map.bounds,
                onChange: setBounds,
                onRemove: clear,
              }
            : undefined,
        onMark:
          !editLocked && drawing
            ? area => {
                setBounds(area);
                setDrawing(false);
              }
            : undefined,
      }}
    />
  );
}
