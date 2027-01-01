import type { MapData } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { Hint } from '../../../../../../shared/ui/react/Hint';
import { Modal } from '../Modal';
import { FurnitureFields } from './FurnitureFields';
import { itemName } from './useFurnitureEditor';
import { localizedRoom } from './roomNames';
import type { MapEditorState } from './useMapEditor';

type Props = {
  editor: MapEditorState;
  map: MapData;
  demo: boolean;
  canSave: boolean;
  furnitureOnly?: boolean;
  t: (key: TextKey) => string;
};

/** The tools above the map while it is edited. */
export function MapEditor({ editor, map, demo, canSave, furnitureOnly, t }: Props) {
  const tools = [
    'renameRoom',
    ...(editor.furniture.revision ? (['furniture'] as const) : []),
    'noGo',
    'noMop',
    'wall',
    'removeRestriction',
    ...(!demo && map.layerRevision ? (['floorLayer'] as const) : []),
    ...(editor.topological ? (['splitRoom'] as const) : []),
    ...(editor.topological && map.rooms.some(room => room.neighbours?.length) ? (['mergeRooms'] as const) : []),
  ] as const;
  return (
    <div className="map-editor">
      <div className="map-editor-top">
        <div className="segments" role="group" aria-label={t('editTools')}>
          {tools
            .filter(kind => !furnitureOnly || kind === 'furniture')
            .map(kind => (
              <Hint key={kind} text={t(`${kind}Hint`)}>
                {described => (
                  <button
                    type="button"
                    {...described}
                    aria-pressed={editor.tool === kind}
                    onClick={() => editor.selectTool(kind)}
                  >
                    {t(kind)}
                  </button>
                )}
              </Hint>
            ))}
        </div>
        <button type="button" className="text-button" onClick={() => editor.selectTool()}>
          {t('cancelEdit')}
        </button>
      </div>
      <div className="map-editor-fields">
        <EditorFields editor={editor} map={map} demo={demo} t={t} />
        <button
          type="button"
          className="primary-button"
          onClick={editor.ask}
          disabled={!canSave || editor.saving || !editor.ready}
        >
          {t('saveEdit')}
        </button>
      </div>
      {furnitureOnly && <p className="info-copy">{t('heldFurnitureHint')}</p>}
      {!canSave && <p className="info-copy">{t('editWhenIdle')}</p>}
    </div>
  );
}

function EditorFields({ editor, map, demo, t }: Omit<Props, 'canSave'>) {
  const { tool, room, neighbours, restrictions } = editor;
  if (tool === 'furniture') return <FurnitureFields state={editor.furniture} t={t} />;
  if (tool === 'floorLayer') {
    const { layer, removing, selectLayer, layerItems, angle, setAngle, layerLine } = editor;
    return (
      <>
        <select
          aria-label={t('layerType')}
          value={layer}
          onChange={e => selectLayer(e.target.value as typeof layer, false)}
        >
          {(['savedCarpet', 'ignoredCarpet', 'thresholds', 'impassableThresholds', 'ramps'] as const).map(key => (
            <option key={key} value={key}>
              {t(key)}
            </option>
          ))}
        </select>
        <div className="segments" role="group" aria-label={t('floorLayer')}>
          <button type="button" aria-pressed={!removing} onClick={() => selectLayer(layer, false)}>
            {t('addItem')}
          </button>
          <button
            type="button"
            disabled={!layerItems.length}
            aria-pressed={removing}
            onClick={() => selectLayer(layer, true)}
          >
            {t('deleteItem')} · {layerItems.length}
          </button>
        </div>
        {removing ? (
          <select
            aria-label={t('pickRestriction')}
            value={editor.removeIndex}
            onChange={e => editor.setRemoveIndex(Number(e.target.value))}
          >
            <option value="-1">{t('pickRestriction')}</option>
            {layerItems.map((_, i) => (
              <option key={i} value={i}>
                {t(layer)} · {i + 1}
              </option>
            ))}
          </select>
        ) : (
          <>
            {layer === 'ramps' && (
              <select aria-label={t('rampAngle')} value={angle} onChange={e => setAngle(Number(e.target.value))}>
                {[0, 90, 180, 270].map(a => (
                  <option key={a} value={a}>
                    {a}°
                  </option>
                ))}
              </select>
            )}
            <span className="editor-hint">
              {t(layerLine ? 'wallDraw' : 'drawLayerArea')} {layer === 'ramps' && t('rampNote')}
            </span>
          </>
        )}
      </>
    );
  }
  if (tool === 'removeRestriction')
    return (
      <select
        aria-label={t('pickRestriction')}
        value={editor.removeIndex}
        onChange={event => editor.setRemoveIndex(Number(event.target.value))}
      >
        <option value="-1">{t(restrictions.length ? 'pickRestriction' : 'noRestrictions')}</option>
        {restrictions.map((item, index) => (
          <option key={item.kind + item.index} value={index}>
            {t(item.kind)} · {item.index + 1}
          </option>
        ))}
      </select>
    );
  if (tool !== 'renameRoom' && tool !== 'splitRoom' && tool !== 'mergeRooms')
    return <span className="editor-hint">{t(tool === 'wall' ? 'wallDraw' : 'drawRestriction')}</span>;
  return (
    <>
      <select aria-label={t('pickRoom')} value={room} onChange={event => editor.chooseRoom(Number(event.target.value))}>
        <option value="0">{t('pickRoom')}</option>
        {map.rooms.map(item => (
          <option key={item.id} value={item.id}>
            {localizedRoom(item, demo, t)}
          </option>
        ))}
      </select>
      {tool === 'renameRoom' ? (
        <input
          aria-label={t('roomName')}
          placeholder={t('roomName')}
          dir="auto"
          maxLength={32}
          value={editor.name}
          disabled={!room}
          onChange={event => editor.setName(event.target.value)}
        />
      ) : tool === 'splitRoom' ? (
        <span className="editor-hint">{t('splitRoomDraw')}</span>
      ) : (
        <select
          aria-label={t('pickNeighbour')}
          value={editor.otherRoom}
          disabled={!neighbours.length}
          onChange={event => editor.setOtherRoom(Number(event.target.value))}
        >
          <option value="0">{t('pickNeighbour')}</option>
          {neighbours.map(item => (
            <option key={item.id} value={item.id}>
              {localizedRoom(item, demo, t)}
            </option>
          ))}
        </select>
      )}
    </>
  );
}

export function EditConfirmation({ editor, demo, canSave, t }: Omit<Props, 'map'>) {
  const { confirm, saving } = editor;
  if (!confirm) return null;
  return (
    <Modal
      title={t('confirmEdit')}
      closeLabel={t('close')}
      close={() => {
        if (!saving) editor.closeConfirm();
      }}
    >
      <div className="edit-confirm">
        <p>{t(demo ? 'demoEditCopy' : 'liveEditCopy')}</p>
        {(confirm.kind === 'mergeRooms' || confirm.kind === 'splitRoom') && <p>{t('topologyConfirmation')}</p>}
        <strong>
          {confirm.kind === 'floorLayer'
            ? [
                t(confirm.change.action === 'remove' ? 'deleteItem' : 'addItem'),
                t(confirm.change.layer),
                confirm.change.action === 'remove'
                  ? String(confirm.change.index + 1)
                  : confirm.change.angle !== undefined
                    ? confirm.change.angle + '°'
                    : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : confirm.kind === 'furniture'
              ? [
                  t(
                    confirm.change.action === 'remove'
                      ? 'deleteItem'
                      : confirm.change.action === 'add'
                        ? 'addItem'
                        : 'updateItem',
                  ),
                  itemName(
                    confirm.change.action === 'remove'
                      ? (editor.furniture.original?.kind ?? 0)
                      : confirm.change.item.kind,
                    t,
                  ),
                  confirm.change.action === 'remove'
                    ? ''
                    : confirm.change.item.width / editor.furniture.unit +
                      ' × ' +
                      confirm.change.item.height / editor.furniture.unit +
                      ' · ' +
                      confirm.change.item.angle +
                      '°',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : confirm.kind === 'renameRoom'
                ? confirm.name
                : confirm.kind === 'removeRestriction'
                  ? `${t(confirm.kind)} · ${t(confirm.restriction)} ${confirm.index + 1}`
                  : t(confirm.kind)}
        </strong>
        <div className="edit-confirm-actions">
          <button
            type="button"
            className="primary-button"
            disabled={saving || !canSave}
            onClick={() => void editor.save()}
          >
            {t('saveEdit')}
          </button>
          <button type="button" className="secondary-button" disabled={saving} onClick={editor.closeConfirm}>
            {t('cancelEdit')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
