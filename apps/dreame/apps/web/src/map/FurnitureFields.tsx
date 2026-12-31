import { RotateCw, Trash2, Undo2 } from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import type { MapEditorState } from './useMapEditor';
import { itemName, catalog } from './useFurnitureEditor';
import { SymbolFor } from './FurnitureLayer';

const hints = ['chooseItem', 'placeItem', 'itemPosition', 'itemInvalid', 'itemRemoval'] as const;

type Fields = { state: MapEditorState['furniture']; t: (key: TextKey) => string };

/**
 * What to add, or the measures of the chosen item. Both keep their place, the unused one unseen: the map
 * below never moves under the pointer when an item is placed, chosen or removed.
 */
export function FurnitureFields({ state: f, t }: Fields) {
  const item = f.removed ? undefined : f.draft;
  const hint = f.removed
    ? 'itemRemoval'
    : item
      ? f.fits
        ? 'itemPosition'
        : 'itemInvalid'
      : f.adding
        ? 'placeItem'
        : 'chooseItem';
  return (
    <div className="furniture-fields">
      <div className="furniture-toolbar">
        <select aria-label={t('selectItem')} value={f.index} onChange={e => f.select(Number(e.target.value))}>
          <option value="-1">{t('selectItem')}</option>
          {f.items.map((entry, i) => (
            <option key={i} value={i}>
              {itemName(entry.kind, t)} · {i + 1}
            </option>
          ))}
        </select>
        <button type="button" className="text-button" hidden={!f.draft && !f.adding} onClick={f.reset}>
          <Undo2 size={16} />
          {t('resetItem')}
        </button>
      </div>
      <div className="furniture-panes">
        <Catalog state={f} t={t} hidden={Boolean(f.draft)} />
        <Measures state={f} t={t} hidden={!item} />
      </div>
      <div role="status" className="furniture-panes editor-hint">
        {hints.map(key => (
          <span key={key} hidden={key !== hint}>
            {t(key)}
          </span>
        ))}
      </div>
    </div>
  );
}

function Catalog({ state: f, t, hidden }: Fields & { hidden: boolean }) {
  return (
    <div className="furniture-catalog" role="group" aria-label={t('addItem')} hidden={hidden}>
      {catalog.map(([kind, key]) => (
        <button key={kind} type="button" aria-pressed={f.adding === kind} onClick={() => f.add(kind)}>
          <svg aria-hidden="true" className="map-furniture" viewBox="0 0 100 100">
            <SymbolFor kind={kind} />
          </svg>
          {t(key)}
        </button>
      ))}
    </div>
  );
}

function Measures({ state: f, t, hidden }: Fields & { hidden: boolean }) {
  return (
    <div className="furniture-toolbar" hidden={hidden}>
      {(['width', 'height'] as const).map(side => (
        <label key={side}>
          {t(side === 'width' ? 'itemWidth' : 'itemDepth')}
          <input
            type="number"
            min={10}
            max={500}
            step="any"
            inputMode="decimal"
            value={(f.draft && f.draft[side] / f.unit) || ''}
            onChange={event => f.size(side, Number(event.target.value))}
          />
        </label>
      ))}
      <button
        type="button"
        className="secondary-button"
        aria-label={t('turnItem')}
        title={t('turnItem')}
        onClick={f.rotate}
      >
        <RotateCw size={17} />
        <bdi>{f.draft?.angle ?? 0}°</bdi>
      </button>
      <button type="button" className="secondary-button furniture-remove" onClick={f.remove}>
        <Trash2 size={16} />
        {t('deleteItem')}
      </button>
    </div>
  );
}
