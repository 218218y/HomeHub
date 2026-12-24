import type { ReactNode } from 'react';
import { ChevronDown, Layers, PencilLine } from 'lucide-react';
import { maxCleaningZones, type Bounds } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';

const demoMapNames: Record<string, TextKey> = { main: 'floor', upper: 'upperFloor' };

type T = (key: TextKey) => string;
type Props = {
  /** The state of saving the view, first in the line. */
  children: ReactNode;
  hasMap: boolean;
  mapState?: 'loading' | 'failed' | 'stale';
  retryMap?: () => void;
  updated?: string;
  editing: boolean;
  /** The chosen zones, while zones are being chosen. */
  zones?: Bounds[];
  removeZone: (index: number) => void;
  clearZones?: () => void;
  selectedRooms: number;
  connect?: ReactNode;
  demo: boolean;
  maps: { id: string; name: string }[];
  mapId: string;
  setMapId: (id: string) => void;
  driveAction?: ReactNode;
  edit?: () => void;
  t: T;
};

/** Below the map: how recent it is, what is selected, the floor, and editing. */
export function MapFooter(props: Props) {
  const { hasMap, mapState, editing, zones, maps, t } = props;
  return (
    <div className="map-footer">
      <div className="map-footer-info">
        {props.children}
        {hasMap && mapState && (
          <span className="map-stale" role="status">
            {t('mapStale')}
          </span>
        )}
        {hasMap && mapState === 'failed' && (
          <button type="button" className="text-button" onClick={props.retryMap}>
            {t('retry')}
          </button>
        )}
        {props.updated && (
          <span>
            {t('lastUpdate')} · <time dir="ltr">{props.updated}</time>
          </span>
        )}
        {zones && hasMap && <span>{t(zones.length >= maxCleaningZones ? 'zoneLimit' : 'draw')}</span>}
        {zones && zones.length > 0 && (
          <ZoneSelection count={zones.length} remove={props.removeZone} clear={props.clearZones} t={t} />
        )}
        {props.selectedRooms > 0 && (
          <b>
            {props.selectedRooms} {t('selected')}
          </b>
        )}
      </div>
      <div className="map-footer-actions">
        {props.connect}
        {!editing && maps.length > 1 && (
          <label className="floor-picker">
            <Layers size={15} />
            <select aria-label={t('floor')} value={props.mapId} onChange={event => props.setMapId(event.target.value)}>
              {maps.map(({ id, name }) => (
                <option key={id} value={id}>
                  {props.demo && demoMapNames[id] ? t(demoMapNames[id]) : name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} />
          </label>
        )}
        <div className="map-edit-actions">
          {props.driveAction}
          {!editing && props.edit && (
            <button type="button" className="secondary-button edit-map-button" onClick={props.edit}>
              <PencilLine size={15} />
              {t('editMap')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ZoneSelection(props: { count: number; remove: (index: number) => void; clear?: () => void; t: T }) {
  const { count, remove, clear, t } = props;
  return (
    <>
      <span>{t('zoneEditHint')}</span>
      <span className="zone-selection-count">
        {count}/{maxCleaningZones} {t('selected')}
      </span>
      <div className="zone-selection-list" role="group" aria-label={t('zoneSelected')}>
        {Array.from({ length: count }, (_, index) => (
          <button
            key={index}
            type="button"
            className="zone-remove"
            aria-label={`${t('removeZone')} ${index + 1}`}
            title={`${t('removeZone')} ${index + 1}`}
            onClick={() => remove(index)}
          >
            {index + 1} <span aria-hidden="true">×</span>
          </button>
        ))}
      </div>
      <button type="button" className="text-button" onClick={clear}>
        {t('clear')}
      </button>
    </>
  );
}
