import { RotateCw, Trash2, Undo2, Plus } from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import type { MapEditorState } from './useMapEditor';
import { itemName, catalog } from './useFurnitureEditor';
import { SymbolFor } from './FurnitureLayer';

export function FurnitureFields({ state: f, t }: { state: MapEditorState['furniture']; t: (key: TextKey) => string }) {
  const item = f.draft;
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
        {item && !f.removed && (
          <>
            {(['width', 'height'] as const).map(side => (
              <label key={side}>
                {t(side === 'width' ? 'itemWidth' : 'itemDepth')}
                <input
                  type="number"
                  min={10}
                  max={500}
                  step="any"
                  inputMode="decimal"
                  value={item[side] / f.unit || ''}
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
              <bdi>{item.angle}°</bdi>
            </button>
            <button type="button" className="secondary-button furniture-remove" onClick={f.remove}>
              <Trash2 size={16} />
              {t('deleteItem')}
            </button>
          </>
        )}
        {(item || f.adding) && (
          <button type="button" className="text-button" onClick={f.reset}>
            <Undo2 size={16} />
            {t('resetItem')}
          </button>
        )}
      </div>
      {!item && (
        <div className="furniture-catalog" role="group" aria-label={t('addItem')}>
          {catalog.map(([kind, key]) => (
            <button key={kind} type="button" aria-pressed={f.adding === kind} onClick={() => f.add(kind)}>
              <svg aria-hidden="true" className="map-furniture" viewBox="0 0 100 100">
                <SymbolFor kind={kind} />
              </svg>
              {t(key)}
            </button>
          ))}
        </div>
      )}
      <div role="status" className="editor-hint">
        {!item && <Plus size={14} aria-hidden="true" />}
        {t(
          f.removed
            ? 'itemRemoval'
            : item
              ? f.fits
                ? 'itemPosition'
                : 'itemInvalid'
              : f.adding
                ? 'placeItem'
                : 'chooseItem',
        )}
      </div>
    </div>
  );
}
