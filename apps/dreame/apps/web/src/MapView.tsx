import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Armchair, Eye, EyeOff, Map as MapIcon, ScanLine } from 'lucide-react';
import type {
  Bounds,
  LiveDock,
  MapData,
  MapEdit,
  MapLive,
  Point,
  Pose,
  Receipt,
} from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { mapTransform, normalize } from '../../../packages/map-renderer/transform';
import { useFurnitureLayer } from './map/useFurnitureLayer';
import { BaseMap } from './map/BaseMap';
import { exclusionArea, zoneAreaId, zoneAreas, type AreaResize, type EditableArea } from './map/editableAreas';
import { EditConfirmation, MapEditor } from './map/MapEditor';
import { MapFooter } from './map/MapFooter';
import { MapLayers } from './map/MapLayers';
import { MapMarks } from './map/MapMarks';
import { MapRefresh, MapTools, NewerViewNotice, Orientation, ViewSaving } from './map/MapTools';
import { RectangleControls, shownBounds } from './map/RectangleControls';
import { localizedRoom } from './map/roomNames';
import { useMapEditor } from './map/useMapEditor';
import { useMapPointer } from './map/useMapPointer';
import { useSavedView } from './map/useSavedView';
import { useFullscreen, useStageSize } from './map/useStage';

export type DriveTarget = { selecting: boolean; point?: Point; onPick: (point?: Point) => void };
export type Scope = 'all' | 'rooms' | 'zone';
type Props = {
  map?: MapData;
  live?: MapLive;
  liveDock?: LiveDock;
  dockedOnMap?: boolean;
  liveProgressStale?: boolean;
  savedCatalogue?: boolean;
  hideSavedRobot?: boolean;
  deviceId: string;
  demo: boolean;
  scope: Scope;
  cleaningJob?: boolean;
  scopeLocked?: boolean;
  activeZones?: Bounds[];
  rooms: number[];
  zones?: Bounds[];
  toggleRoom: (id: number) => void;
  addZone?: (bounds: Bounds) => void;
  updateZone?: (index: number, expected: Bounds, next: Bounds) => void;
  removeZone?: (index: number) => void;
  clearZones?: () => void;
  planArea?: {
    exclusion?: Bounds;
    path?: string;
    onMark?: (bounds: Bounds) => void;
    resize?: AreaResize;
  };
  maps: { id: string; name: string }[];
  mapId: string;
  setMapId: (id: string) => void;
  connection?: TextKey;
  metrics?: ReactNode;
  headerAction?: ReactNode;
  progress?: ReactNode;
  connect?: ReactNode;
  warning?: ReactNode;
  updated?: string;
  readOnly?: boolean;
  drivePreview?: boolean;
  driveAction?: ReactNode;
  driveTarget?: DriveTarget;
  mapState?: 'loading' | 'failed' | 'stale';
  retryMap?: () => void;
  /** Asks the robot which map it uses now, and for that map. */
  refresh?: { run: () => void; busy: boolean };
  csrf?: string;
  canEdit: boolean;
  /** A temporary area holds the map: only the furniture can be edited, and a draft belongs to that hold. */
  manualHold?: string;
  canSave: boolean;
  saveEdit: (edit: MapEdit) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
};

const unmeasuredSize: Point = [1, 1];
const noRooms: number[] = [];

/** What may be chosen, drawn and edited on the map now, and how its coordinates reach the screen. */
function useMapScene(props: Props) {
  const { map, live, scope, t, demo, mapState } = props;
  const readOnly = props.readOnly === true;
  const surface = useRef<SVGSVGElement>(null);
  const saved = useSavedView({
    deviceId: props.deviceId,
    mapId: props.mapId,
    loadedMap: map?.id,
    demo,
    readOnly,
    csrf: props.csrf,
  });
  const { view } = saved;
  const mapKey = `${props.deviceId}.${props.mapId}`;
  const { stage, size: measuredSize } = useStageSize();
  const size = measuredSize ?? unmeasuredSize;
  const editor = useMapEditor({
    map,
    mapKey: JSON.stringify([mapKey, props.manualHold]),
    demo,
    canSave: props.canSave,
    saveEdit: props.saveEdit,
    t,
  });
  const editing = editor.tool !== undefined;

  // Choosing needs a current map of a robot that is not cleaning.
  const choosing = !props.scopeLocked && !readOnly && !mapState;
  const selectRooms = choosing && scope === 'rooms' && !editing;
  const selectZones = choosing && scope === 'zone' && Boolean(props.addZone);
  const markArea = choosing ? props.planArea?.onMark : undefined;
  const resize = choosing ? props.planArea?.resize : undefined;
  const zones = !editing && selectZones ? (props.zones ?? []) : [];
  const drawing = editing ? editor.draws : selectZones || Boolean(markArea);
  const context = [
    mapKey,
    map?.revision,
    scope,
    props.scopeLocked,
    mapState,
    Boolean(markArea),
    Boolean(resize),
    editor.tool,
    editor.tool === 'floorLayer'
      ? [editor.layer, editor.removing, map?.layerRevision].join('/')
      : editor.tool === 'furniture'
        ? map?.furnitureRevision
        : undefined,
  ].join('|');
  const [selectedId, selectArea] = useState<string>();
  useLayoutEffect(() => selectArea(undefined), [context]);
  function removeZone(index: number) {
    props.removeZone?.(index);
    selectArea(undefined);
  }
  const areas = editableAreas();
  const selectedArea = areas.find(area => area.id === selectedId) ?? areas.at(-1);

  const angle = normalize((map?.rotation ?? 0) + view.rotation);
  const bounds = map?.contentBounds ?? map?.bounds;
  const { zoom, offset } = view;
  const transform = useMemo(
    () =>
      mapTransform(
        bounds ?? [0, 0, 1, 1],
        angle,
        size,
        zoom,
        [offset[0] * size[0], offset[1] * size[1]],
        props.drivePreview,
      ),
    [bounds, angle, size, zoom, offset, props.drivePreview],
  );
  const roomNames = useMemo(
    () => (selectRooms && map ? new Map(map.rooms.map(room => [room.id, localizedRoom(room, demo, t)])) : undefined),
    [selectRooms, map, demo, t],
  );
  const pointer = useMapPointer({
    surface,
    map,
    view,
    update: saved.update,
    touched: saved.touch,
    size,
    viewPending: saved.pending,
    transform,
    areas,
    selectArea,
    context,
    mapKey,
    drawing,
    drawsLine: editor.drawsLine,
    markArea: editing ? undefined : markArea,
    onDraw(shape) {
      if (editing) editor.setMark(shape);
      else {
        props.addZone?.(shape);
        selectArea(zoneAreaId(zones.length));
      }
    },
    picking: editor.tool === 'furniture' || props.driveTarget?.selecting === true,
    onPick: (point, room) =>
      editor.tool === 'furniture'
        ? editor.furniture.pick(point)
        : props.driveTarget?.onPick(room && room > 0 && !restricted(map, point) ? point : undefined),
    onTap(room) {
      if (!editor.tapRoom(room) && roomNames?.has(room)) props.toggleRoom(room);
    },
  });

  function editableAreas(): EditableArea[] {
    if (editor.tool === 'furniture' && editor.furniture.area) return [editor.furniture.area];
    if (editing || !map) return [];
    if (resize) return [exclusionArea(resize, t)];
    if (!props.updateZone || !props.removeZone) return [];
    return zoneAreas({ zones, map, demo, t, update: props.updateZone, remove: removeZone });
  }
  const shownZones = zones.map((zone, index) =>
    shownBounds({ id: zoneAreaId(index), bounds: zone }, pointer.rectangleDraft),
  );
  const activeRooms = props.scopeLocked ? props.rooms : live?.activeRooms;
  // While a job runs, only its rooms keep their colour. A job of zones has no rooms of its own.
  const inJob = activeRooms?.length || props.activeZones?.length ? activeRooms : undefined;
  const focused = !editing && props.cleaningJob ? inJob : undefined;
  const selected = editing
    ? editor.room
      ? [editor.room, ...(editor.otherRoom ? [editor.otherRoom] : [])]
      : noRooms
    : props.cleaningJob
      ? noRooms
      : props.rooms;
  return {
    readOnly,
    surface,
    stage,
    saved,
    size,
    measured: measuredSize !== undefined,
    editor,
    editing,
    selectRooms,
    selectZones,
    zones,
    shownZones,
    drawing,
    removeZone,
    areas,
    selectedArea,
    selectArea,
    angle,
    transform,
    roomNames,
    pointer,
    // A first tap marks one corner; it is shown only while an area may be marked.
    markAnchor: markArea && pointer.markAnchor,
    focused,
    selected,
  };
}

type Scene = ReturnType<typeof useMapScene>;

/** The map of one floor, with what is chosen on it. The parts of it are in `map/`. */
export function MapView(props: Props) {
  const { map, live, t, demo, mapState } = props;
  const { panel, fullscreen, toggle } = useFullscreen();
  const scene = useMapScene(props);
  const furniture = useFurnitureLayer(props.deviceId, map?.id);
  const { readOnly, saved, size, editor, editing, zones, pointer } = scene;
  const dock = props.liveDock ? props.liveDock.pose : map?.dock;
  const heading = readOnly && !props.drivePreview ? 'historyMap' : 'map';
  const cleaned = editing ? undefined : live?.coverage;
  return (
    <section
      ref={panel}
      className={`map-card panel ${props.drivePreview ? 'drive-preview-map' : readOnly ? 'history-map' : ''}`}
      aria-label={t(heading)}
    >
      <MapHeader props={props} heading={t(heading)} dock={dock} />
      {props.progress}
      {props.warning}
      {props.liveProgressStale && (
        <p className="map-warning" data-note="true" role="status">
          {t('mapProgressStale')}
        </p>
      )}
      {editing && map && (
        <MapEditor
          furnitureOnly={props.manualHold !== undefined}
          editor={editor}
          map={map}
          demo={demo}
          canSave={props.canSave}
          t={t}
        />
      )}
      <div
        ref={scene.stage}
        className={`map-stage ${scene.drawing ? 'drawing' : ''}`}
        data-picking={props.driveTarget?.selecting || undefined}
      >
        {readOnly && map && <CoverageLegend coverage={cleaned} t={t} />}
        {readOnly && map && <MapLayersLegend map={map} furniture={furniture} t={t} />}
        {props.refresh && <MapRefresh {...props.refresh} t={t} />}
        {!map || !scene.measured || saved.pending ? (
          <MapPlaceholder
            text={
              mapState === 'failed'
                ? 'mapLoadFailed'
                : saved.pending || (map && !scene.measured) || mapState === 'loading'
                  ? 'mapLoading'
                  : 'mapEmpty'
            }
            retry={mapState === 'failed' ? { run: props.retryMap } : undefined}
            t={t}
          />
        ) : (
          <>
            <Orientation angle={scene.angle} reset={() => saved.update({ ...saved.view, rotation: 0 })} t={t} />
            <MapCanvas
              showFurniture={furniture.visible}
              map={map}
              scene={scene}
              props={props}
              heading={t(heading)}
              dock={dock}
            />
            <MapTools
              saved={saved}
              zoomTo={next => pointer.zoomAt(next, [size[0] / 2, size[1] / 2])}
              fullscreen={!props.drivePreview && document.fullscreenEnabled ? { on: fullscreen, toggle } : undefined}
              t={t}
            />
          </>
        )}
        {!readOnly && <NewerViewNotice saved={saved} t={t} />}
      </div>
      {!readOnly && (
        <MapFooter
          hasMap={Boolean(map)}
          mapState={mapState}
          retryMap={props.retryMap}
          updated={props.updated}
          editing={editing}
          zones={!editing && scene.selectZones ? zones : undefined}
          removeZone={scene.removeZone}
          clearZones={props.clearZones}
          selectedRooms={!editing && props.scope === 'rooms' ? props.rooms.length : 0}
          connect={props.connect}
          demo={demo}
          maps={props.maps}
          mapId={props.mapId}
          setMapId={props.setMapId}
          driveAction={props.driveAction}
          edit={props.canEdit ? () => editor.selectTool(props.manualHold ? 'furniture' : 'renameRoom') : undefined}
          t={t}
        >
          {map && <CoverageLegend coverage={cleaned} t={t} />}
          {map && <MapLayersLegend map={map} furniture={furniture} t={t} />}
          <ViewSaving saved={saved} t={t} />
        </MapFooter>
      )}
      <EditConfirmation editor={editor} demo={demo} canSave={props.canSave} t={t} />
    </section>
  );
}

type PartProps = { props: Props; heading: string; dock?: Pose | null };

function MapHeader({ props, heading, dock }: PartProps) {
  const { t } = props;
  return (
    <div className="map-header">
      <div className="map-title">
        <span className="small-icon">
          <MapIcon size={18} />
        </span>
        <div>
          <h2>{heading}</h2>
          {props.connection && (
            <span className="map-label" data-state={props.connection}>
              <i />
              {t(props.connection)}
            </span>
          )}
          {dock && !props.demo && !props.readOnly && props.connection && (
            <span className="map-label">{t(props.liveDock ? 'dockPositionLive' : 'dockPositionSaved')}</span>
          )}
          {props.savedCatalogue && <span className="map-label">{t('mapCatalogueVerified')}</span>}
        </div>
      </div>
      {props.metrics}
      {props.headerAction}
    </div>
  );
}

function MapCanvas({
  map,
  scene,
  props,
  heading,
  dock,
  showFurniture,
}: PartProps & { map: MapData; scene: Scene; showFurniture: boolean }) {
  const { demo, t } = props;
  const { editor, editing, areas, transform, size, pointer, shownZones, focused, selected } = scene;
  return (
    <svg
      ref={scene.surface}
      className="map-canvas"
      role={scene.selectRooms || areas.length ? 'group' : 'img'}
      aria-label={heading}
      direction="ltr"
      {...pointer.handlers}
    >
      <g transform={transform.svg}>
        <BaseMap
          showFurniture={showFurniture || editor.tool === 'furniture'}
          map={
            editor.tool === 'furniture'
              ? { ...map, furnitureItems: editor.furniture.preview(pointer.rectangleDraft?.bounds) }
              : map
          }
          selected={selected}
          focused={focused}
          demo={demo}
          roomNames={scene.roomNames}
          rooms={scene.selectRooms ? props.rooms : undefined}
          toggleRoom={props.toggleRoom}
        />
        <MapLayers
          map={map}
          live={props.live}
          editor={editor}
          markAnchor={scene.markAnchor}
          plan={pointer.rectangleDraft?.id === 'exclusion' ? undefined : props.planArea}
          activeZones={props.activeZones}
          zones={shownZones}
          drawn={scene.drawing ? (pointer.draft ?? (editing ? editor.mark : undefined)) : undefined}
          planDraft={props.planArea !== undefined}
        />
      </g>
      <MapMarks
        map={map}
        demo={demo}
        wide={size[0] > 400}
        angle={scene.angle}
        place={transform.worldToScreen}
        zones={shownZones}
        chosen={editing ? noRooms : (focused ?? selected)}
        focused={focused}
        dock={dock}
        dockLive={props.liveDock !== undefined}
        target={props.driveTarget?.point}
        robot={robotPose(props)}
        t={t}
      />
      <RectangleControls
        areas={areas}
        selected={scene.selectedArea}
        select={scene.selectArea}
        pointer={pointer}
        place={transform.worldToScreen}
        size={size}
        t={t}
      />
    </svg>
  );
}

/** A no-go area is not a place to send the robot to. */
function restricted(map: MapData | undefined, [x, y]: Point) {
  return map?.noGo.some(
    ([x0, y0, x1, y1]) =>
      x >= Math.min(x0, x1) && x <= Math.max(x0, x1) && y >= Math.min(y0, y1) && y <= Math.max(y0, y1),
  );
}

/** Where to draw the robot. An old position is not shown as if it were the present one. */
function robotPose({ map, live, liveDock, dockedOnMap, readOnly, drivePreview, ...props }: Props) {
  if (dockedOnMap && !readOnly && !drivePreview && liveDock?.pose) return liveDock.pose;
  if (props.liveProgressStale) return undefined;
  return live?.robot ?? (drivePreview || props.hideSavedRobot ? undefined : map?.savedRobot);
}

/** What the drawn lines mean: below the map, or in the corner of a map that has nothing below it. */
function MapLayersLegend({
  map,
  furniture,
  t,
}: {
  map: MapData;
  furniture: ReturnType<typeof useFurnitureLayer>;
  t: Props['t'];
}) {
  const layers = [
    [[...(map.savedCarpet ?? []), ...(map.carpetEllipses ?? [])], 'mapSavedCarpet', 'saved-carpet'],
    [map.ignoredCarpet, 'mapIgnoredCarpet', 'ignored-carpet'],
    [map.thresholds, 'mapThresholds', 'map-threshold'],
    [map.impassableThresholds, 'mapImpassableThresholds', 'map-impassable'],
    [map.ramps, 'mapRamps', 'map-ramp'],
  ] as const;
  const hasFurniture = !!map.furnitureItems?.length;
  if (!hasFurniture && !layers.some(([items]) => items?.length)) return null;
  const toggleLabel = t(furniture.visible ? 'hideFurniture' : 'showFurniture');
  return (
    <ul className="map-layers-legend">
      {hasFurniture && (
        <li>
          <button
            type="button"
            className="map-furniture-toggle"
            aria-pressed={furniture.visible}
            title={toggleLabel}
            aria-label={t('mapFurniture')}
            onClick={furniture.toggle}
          >
            <Armchair size={16} aria-hidden="true" />
            {t('mapFurniture')}
            {furniture.visible ? <Eye size={15} aria-hidden="true" /> : <EyeOff size={15} aria-hidden="true" />}
          </button>
        </li>
      )}
      {layers.map(([items, label, style]) =>
        items?.length ? (
          <li key={label}>
            <i className={style} aria-hidden="true" />
            {t(label)}
          </li>
        ) : null,
      )}
    </ul>
  );
}

function CoverageLegend({ coverage, t }: { coverage?: MapLive['coverage']; t: Props['t'] }) {
  if (!coverage?.sweep && !coverage?.mop) return null;
  return (
    <div className="map-legend">
      {coverage.sweep && (
        <span>
          <i className="legend-sweep" />
          {t('sweep')}
        </span>
      )}
      {coverage.mop && (
        <span>
          <i className="legend-mop" />
          {t('mop')}
        </span>
      )}
    </div>
  );
}

function MapPlaceholder(props: { text: TextKey; retry?: { run?: () => void }; t: Props['t'] }) {
  const { text, retry, t } = props;
  return (
    <div className="empty map-empty">
      <ScanLine size={36} />
      <p role="status">{t(text)}</p>
      {retry && (
        <button type="button" className="secondary-button" onClick={retry.run}>
          {t('retry')}
        </button>
      )}
    </div>
  );
}
