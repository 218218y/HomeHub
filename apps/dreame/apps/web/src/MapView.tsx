import { decodeOptionalView } from '../../../packages/api-contracts/decode';
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointer, ReactNode, KeyboardEvent as ReactKeyboard } from 'react';
import { maxCleaningZones } from '../../../packages/api-contracts';
import type { Receipt } from '../../../packages/api-contracts';
import {
  Armchair,
  Bath,
  BedDouble,
  ChevronDown,
  DoorOpen,
  Laptop,
  Layers,
  LocateFixed,
  Maximize2,
  Minimize2,
  Map as MapIcon,
  Minus,
  PencilLine,
  Plus,
  RotateCcw,
  RotateCw,
  ScanLine,
  Soup,
  Undo2,
  Utensils,
  X,
} from 'lucide-react';
import type {
  Bounds,
  LiveDock,
  MapData,
  MapEdit,
  MapLive,
  MapPreference as View,
  Point,
  RestrictionKind,
} from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { mapTransform, normalize, orderedBounds } from '../../../packages/map-renderer/transform';
import { demoRoomKeys } from './demo';
import { Modal } from './Modal';
import { edgeCenter, resizeEdges, editRectangle, rectangleKeyDelta } from './exclusionResize';
import type { ResizeEdge, RectangleOperation } from './exclusionResize';
import { ApiError, mapPreferencePath, read, saveMapPreference } from './api';

export type DriveTarget = { selecting: boolean; point?: Point; onPick: (point?: Point) => void };
export type Scope = 'all' | 'rooms' | 'zone';
type CanvasEdit = Exclude<MapEdit, { kind: 'roomProfile' }>;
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
    resize?: { bounds: Bounds; limits: Bounds; onChange: (bounds: Bounds) => void; onRemove: () => void };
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
  csrf?: string;
  canEdit: boolean;
  canSave: boolean;
  saveEdit: (edit: MapEdit) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
};
type EditableArea = {
  id: string;
  bounds: Bounds;
  limits: Bounds;
  minimumSize: number;
  label: string;
  onChange: (bounds: Bounds) => void;
  onRemove: () => void;
};
type RoomColours = [fill: string, outline: string];
const palette: [RoomColours, ...RoomColours[]] = [
  ['#c3dfd1', '#93bba9'],
  ['#c5dce7', '#a3bfcb'],
  ['#e1d6eb', '#c5b3d7'],
  ['#dce6c6', '#b8c8a7'],
  ['#edddc4', '#cbb99b'],
  ['#dae3dd', '#b8c7bd'],
  ['#d1e4e6', '#a6c3c7'],
];
const roomIcons = [Armchair, Soup, Utensils, BedDouble, Laptop, DoorOpen, Bath];
const mapNames: Record<string, TextKey> = { main: 'floor', upper: 'upperFloor' };
const toolSize = 17;
const minZoom = 0.65;
const maxZoom = 4;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const colorFor = (id: number) => palette[(((id - 1) % palette.length) + palette.length) % palette.length] ?? palette[0];

const defaultView: View = { zoom: 1, offset: [0, 0], rotation: 0 };
const unmeasuredSize: Point = [1, 1];
function validView(value: View | null): value is View {
  return Boolean(
    value &&
    [0, 90, 180, 270].includes(value.rotation) &&
    value.zoom >= minZoom &&
    value.zoom <= maxZoom &&
    Array.isArray(value.offset) &&
    value.offset.length === 2 &&
    value.offset.every(n => Number.isFinite(n) && Math.abs(n) <= 2),
  );
}
function sameGeometry(a: View, b: View) {
  return a.rotation === b.rotation && a.zoom === b.zoom && a.offset[0] === b.offset[0] && a.offset[1] === b.offset[1];
}
function readView(key: string, legacy: string): View {
  try {
    const rotation = Number(localStorage.getItem(legacy) ?? 0);
    const raw: View | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    const angle = raw?.rotation ?? rotation;
    const offset = raw?.offset;
    return {
      rotation: Number.isFinite(angle) ? normalize(angle) : 0,
      zoom: Number.isFinite(raw?.zoom) ? clamp(raw!.zoom!, minZoom, maxZoom) : 1,
      changedAt:
        validView(raw) && Number.isSafeInteger(raw.changedAt) && raw.changedAt! > 0 ? raw.changedAt : undefined,
      offset:
        Array.isArray(offset) && offset.length === 2 && offset.every(n => typeof n === 'number' && Number.isFinite(n))
          ? [clamp(offset[0], -2, 2), clamp(offset[1], -2, 2)]
          : [0, 0],
    };
  } catch {
    return defaultView;
  }
}

const viewKeys = (deviceId: string, mapId: string | undefined) => ({
  current: `dreame.mapView.${deviceId}.${mapId}`,
  legacy: `dreame.rotation.${deviceId}.${mapId}`,
});

/** The angle the main map is shown at: the map's own rotation plus the one the viewer chose. */
export function savedMapAngle(map: MapData, deviceId: string) {
  const keys = viewKeys(deviceId, map.id);
  return normalize((map.rotation ?? 0) + readView(keys.current, keys.legacy).rotation);
}

export function localizedRoom(room: MapData['rooms'][number], demo: boolean, t: Props['t']) {
  const demoKey = demo && room.type !== 0 ? demoRoomKeys[room.id] : undefined;
  if (demoKey) return t(demoKey);
  const keys: Record<string, TextKey> = {
    'Living Room': 'living',
    'Primary Bedroom': 'masterBedroom',
    Study: 'study',
    Kitchen: 'kitchen',
    'Dining Hall': 'dining',
    Bathroom: 'bathroom',
    Balcony: 'balcony',
    Corridor: 'corridor',
    'Utility Room': 'utility',
    'Recreation Area': 'recreation',
    'Secondary Bedroom': 'secondaryBedroom',
    Closet: 'closet',
    Office: 'study',
  };
  const number = room.nameIndex && room.nameIndex > 0 ? ` ${room.nameIndex + 1}` : '';
  const key = room.type && keys[number ? room.name.slice(0, -number.length) : room.name];
  return key ? t(key) + number : room.name;
}

const noRooms: number[] = [];
export const BaseMap = memo(function BaseMap({
  map,
  selected,
  focused,
  demo,
  roomNames,
  rooms,
  toggleRoom,
}: {
  map: MapData;
  selected: number[];
  focused?: number[];
  demo: boolean;
  roomNames?: Map<number, string>;
  rooms?: number[];
  toggleRoom: Props['toggleRoom'];
}) {
  return (
    <>
      {map.shapes.map(({ id, d }) => {
        const [fill, stroke] = colorFor(id);
        const picked = selected.includes(id);
        const state = id && focused ? (focused.includes(id) ? 'active' : 'muted') : undefined;
        const outline = picked ? '#4680b2' : state === 'muted' ? '#c6ccd4' : stroke;
        const roomName = roomNames?.get(id);
        return (
          <path
            data-room-shape={id}
            key={id}
            d={d}
            fill={id ? fill : '#aebcb5'}
            stroke={id && demo ? outline : undefined}
            strokeWidth={picked ? 2 : 1.5}
            vectorEffect="non-scaling-stroke"
            data-selected={picked || undefined}
            data-room-state={state}
            role={roomName ? 'button' : undefined}
            tabIndex={roomName ? 0 : undefined}
            aria-label={roomName}
            aria-pressed={roomName ? rooms?.includes(id) : undefined}
            onClick={
              roomName
                ? event => {
                    if (event.detail === 0) toggleRoom(id);
                  }
                : undefined
            }
            onKeyDown={
              roomName
                ? event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    if (!event.repeat) toggleRoom(id);
                  }
                : undefined
            }
            className="room-shape"
          />
        );
      })}
      {demo && map.id === 'main' && (
        <g className="furniture" fill="none" strokeWidth="2.5" pointerEvents="none">
          <rect x="121" y="184" width="33" height="113" rx="9" />
          <path d="M130 187V293 M130 223H154 M130 260H154" />
          <rect x="212" y="257" width="108" height="34" rx="6" />
          <path d="M254 259V289 M284 259V289" />
          <rect x="526" y="240" width="99" height="18" rx="3" />
          <path d="M601 242V255 M570 242V255" />
          <rect x="578" y="61" width="112" height="77" rx="7" />
          <path d="M578 109H690 M590 113H626V131H590Z M641 113H677V131H641Z" />
          <rect x="124" y="491" width="70" height="48" rx="17" />
          <path d="M138 487V477H181V487" />
          <rect x="687" y="484" width="52" height="32" rx="4" />
          <rect x="713" y="230" width="28" height="39" rx="8" />
        </g>
      )}
      <g pointerEvents="none">
        {map.carpet.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="carpet" />
        ))}
        {map.noGo.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-go" />
        ))}
        {map.noMop?.map(([x, y, x1, y1], i) => (
          <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-mop" />
        ))}
        {map.walls.map(([x1, y1, x2, y2], i) => (
          <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} className="virtual-wall" />
        ))}
      </g>
    </>
  );
});

export function MapView(props: Props) {
  const { map, live, scope, t, demo } = props;
  const surface = useRef<SVGSVGElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const floorClip = useId();
  const [measuredSize, setSize] = useState<Point>();
  const size = measuredSize ?? unmeasuredSize;
  const { current: mapKey, legacy: legacyKey } = viewKeys(props.deviceId, props.mapId);
  const viewPath =
    !props.demo && !props.readOnly && map?.id && props.csrf ? mapPreferencePath(props.deviceId, map.id) : undefined;
  const [loadedView, setLoadedView] = useState<string>();
  const cachedView = useMemo(
    () => (props.readOnly ? defaultView : readView(mapKey, legacyKey)),
    [mapKey, legacyKey, props.readOnly],
  );
  const [savedView, setSavedView] = useState(() => ({ key: mapKey, value: cachedView }));
  const view = savedView.key === mapKey ? savedView.value : cachedView;
  useLayoutEffect(() => {
    setSavedView(current => (current.key === mapKey ? current : { key: mapKey, value: cachedView }));
  }, [mapKey, cachedView]);
  const viewPending = viewPath !== undefined && viewPath !== loadedView && view.changedAt === undefined;
  const { zoom, rotation, offset } = view;
  const [draft, setDraft] = useState<Bounds>();
  const [rectangleDraft, setRectangleDraft] = useState<{ id: string; bounds: Bounds }>();
  const [selectedArea, setSelectedArea] = useState<string>();
  const resize = !props.scopeLocked && !props.readOnly && !props.mapState ? props.planArea?.resize : undefined;
  const canResize = Boolean(resize);
  const [markAnchor, setMarkAnchor] = useState<Point>();
  const selectExclusion = Boolean(props.planArea?.onMark) && !props.scopeLocked && !props.readOnly && !props.mapState;
  const [editTool, setEditTool] = useState<CanvasEdit['kind']>();
  const selectRooms = scope === 'rooms' && !props.scopeLocked && !editTool && !props.readOnly && !props.mapState;
  const roomNames = useMemo(
    () => (selectRooms && map ? new Map(map.rooms.map(room => [room.id, localizedRoom(room, demo, t)])) : undefined),
    [selectRooms, map, demo, t],
  );
  const [editRoom, setEditRoom] = useState(0);
  const [otherRoom, setOtherRoom] = useState(0);
  const [editName, setEditName] = useState('');
  const [removeIndex, setRemoveIndex] = useState(-1);
  const [editMark, setEditMark] = useState<Bounds>();
  const [confirm, setConfirm] = useState<CanvasEdit>();
  const [saving, setSaving] = useState(false);
  const drag = useRef<{
    start: Point;
    world: Point;
    offset: Point;
    room?: number;
    id: number;
    rectangle?: {
      id: string;
      operation: RectangleOperation;
      original: Bounds;
      limits: Bounds;
      minimumSize: number;
      startWorld: Point;
    };
  }>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<{ center: Point; span: number; initial: View; latest: View }>(null);
  const viewChanges = useRef(0);
  const [saveFailure, setSaveFailure] = useState<{ key: string; status?: number }>();
  const [newerViews, setNewerViews] = useState(() => new Map<string, { value: View; conflict: boolean }>());
  const newerView = newerViews.get(mapKey);
  const [savingView, setSavingView] = useState<string>();
  const lastChange = useRef(0);
  const pendingViews = useRef(new Map<string, string>());
  const viewWrite = useRef<{
    path: string;
    view: View;
    csrf: string;
    key: string;
    token: string;
    timer: ReturnType<typeof setTimeout>;
  }>(null);
  const saveQueue = useRef(Promise.resolve());

  function offerView(key: string, value: View, conflict: boolean) {
    setNewerViews(current => new Map(current).set(key, { value, conflict }));
  }

  function dismissView() {
    setNewerViews(current => {
      if (!current.has(mapKey)) return current;
      const next = new Map(current);
      next.delete(mapKey);
      return next;
    });
  }

  function flushView(path?: string) {
    const write = viewWrite.current;
    if (!write || write.path !== path) return;
    clearTimeout(write.timer);
    viewWrite.current = null;
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        const newer = await saveMapPreference(write.path, write.view, write.csrf);
        if (pendingViews.current.get(write.key) !== write.token) return;
        pendingViews.current.delete(write.key);
        try {
          if (localStorage.getItem(write.key + '.pending') === write.token) {
            localStorage.removeItem(write.key + '.pending');
            if (newer) localStorage.setItem(write.key, JSON.stringify(newer));
          }
        } catch {
          /* Browser storage is optional. */
        }
        if (newer) {
          lastChange.current = Math.max(lastChange.current, newer.changedAt ?? 0);
          offerView(write.key, newer, true);
        }
        setSavingView(current => (current === write.key ? undefined : current));
        setSaveFailure(current => (current?.key === write.key ? undefined : current));
      } catch (error) {
        if (pendingViews.current.get(write.key) === write.token) {
          setSavingView(current => (current === write.key ? undefined : current));
          setSaveFailure({ key: write.key, status: error instanceof ApiError ? error.status : undefined });
        }
      }
    });
  }

  useEffect(() => {
    if (!viewPath) {
      setLoadedView(undefined);
      return;
    }
    const controller = new AbortController();
    const version = viewChanges.current;
    let token = pendingViews.current.get(mapKey);
    try {
      token ??= localStorage.getItem(mapKey + '.pending') ?? undefined;
    } catch {
      /* Browser storage is optional. */
    }
    if (token && props.csrf) {
      pendingViews.current.set(mapKey, token);
      viewWrite.current = {
        path: viewPath,
        key: mapKey,
        token,
        view: view,
        csrf: props.csrf,
        timer: setTimeout(() => flushView(viewPath), 0),
      };
      setLoadedView(viewPath);
    } else
      read(
        viewPath,
        decodeOptionalView,
        'GET',
        undefined,
        undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]),
      )
        .then(remote => {
          if (
            !validView(remote) ||
            controller.signal.aborted ||
            version !== viewChanges.current ||
            (remote.changedAt ?? 0) < (view.changedAt ?? 0)
          )
            return;
          if (view.changedAt === undefined) setSavedView({ key: mapKey, value: remote });
          else if (!sameGeometry(remote, view)) offerView(mapKey, remote, false);
          lastChange.current = Math.max(lastChange.current, remote.changedAt ?? 0);
          try {
            if (!localStorage.getItem(mapKey + '.pending')) localStorage.setItem(mapKey, JSON.stringify(remote));
          } catch {
            /* Browser storage is optional. */
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) setLoadedView(viewPath);
        });
    const flush = () => flushView(viewPath);
    window.addEventListener('pagehide', flush);
    return () => {
      controller.abort();
      window.removeEventListener('pagehide', flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The saved view is read once for a map; later edits are sent by updateView.
  }, [mapKey, viewPath]);
  useEffect(() => {
    setDraft(undefined);
    drag.current = null;
    touches.current.clear();
    pinch.current = null;
  }, [mapKey, map?.revision]);
  useEffect(() => {
    function onFullscreen() {
      setFullscreen(document.fullscreenElement === panel.current);
    }
    document.addEventListener('fullscreenchange', onFullscreen);
    return () => document.removeEventListener('fullscreenchange', onFullscreen);
  }, []);
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    function measure(width: number, height: number) {
      setSize(previous =>
        !(width > 0 && height > 0)
          ? undefined
          : previous?.[0] === width && previous?.[1] === height
            ? previous
            : [width, height],
      );
    }
    const css = getComputedStyle(element);
    measure(
      parseFloat(css.width) -
        parseFloat(css.borderLeftWidth) -
        parseFloat(css.borderRightWidth) -
        parseFloat(css.paddingLeft) -
        parseFloat(css.paddingRight),
      parseFloat(css.height) -
        parseFloat(css.borderTopWidth) -
        parseFloat(css.borderBottomWidth) -
        parseFloat(css.paddingTop) -
        parseFloat(css.paddingBottom),
    );
    const observer = new ResizeObserver(
      ([entry]) => entry && measure(entry.contentRect.width, entry.contentRect.height),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    drag.current = null;
    touches.current.clear();
    pinch.current = null;
    setDraft(undefined);
    setRectangleDraft(undefined);
    setMarkAnchor(undefined);
    setSelectedArea(undefined);
  }, [mapKey, map?.revision, scope, props.scopeLocked, props.mapState, selectExclusion, canResize, editTool]);
  useEffect(() => {
    setEditTool(undefined);
    setConfirm(undefined);
    setEditMark(undefined);
    setEditRoom(0);
    setOtherRoom(0);
    setEditName('');
  }, [mapKey, map?.revision]);

  const angle = normalize((map?.rotation ?? 0) + rotation);
  const bounds = map?.contentBounds ?? map?.bounds;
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
  // View changes from toolbar/remote preferences invalidate a pointer edit;
  // never commit a delta calculated in two different coordinate systems.
  useLayoutEffect(() => {
    if (drag.current?.rectangle) {
      drag.current = null;
      setRectangleDraft(undefined);
    }
  }, [transform]);
  const place = transform.worldToScreen;
  const inverse = transform.screenToWorld;
  const lineTool = editTool === 'wall' || editTool === 'splitRoom';
  const selectZones =
    scope === 'zone' && !props.scopeLocked && !props.readOnly && !props.mapState && Boolean(props.addZone);
  const zones = !editTool && selectZones ? (props.zones ?? []) : [];
  function removeEditableZone(index: number) {
    props.removeZone?.(index);
    setSelectedArea(undefined);
  }
  const editableAreas: EditableArea[] =
    !editTool && map
      ? resize
        ? [
            {
              id: 'exclusion',
              bounds: resize.bounds,
              limits: resize.limits,
              minimumSize: 100,
              label: t('planMoveArea'),
              onChange: resize.onChange,
              onRemove: resize.onRemove,
            },
          ]
        : props.updateZone && props.removeZone
          ? zones.map((bounds, index) => ({
              id: `zone-${index}`,
              bounds,
              limits: map.bounds,
              // Native zone preparation requires >=100 mm and strictly more than two
              // grid cells, including rounded wire coordinates. Demo uses a smaller grid.
              minimumSize: Math.max(demo ? 1 : 100, Math.ceil(2 * (map.gridSize ?? (demo ? 5 : 50))) + 2),
              label: `${t('zoneMoveArea')} ${index + 1}`,
              onChange: next => props.updateZone?.(index, bounds, next),
              onRemove: () => removeEditableZone(index),
            }))
          : []
      : [];
  const selectedRectangle = editableAreas.find(area => area.id === selectedArea) ?? editableAreas.at(-1);
  function displayedBounds(area: EditableArea): Bounds {
    return rectangleDraft?.id === area.id ? rectangleDraft.bounds : area.bounds;
  }
  const drawing =
    editTool === 'wall' ||
    editTool === 'noGo' ||
    editTool === 'noMop' ||
    (editTool === 'splitRoom' && editRoom > 0) ||
    (!editTool && (selectZones || selectExclusion));
  const topological = !props.demo && Boolean(map?.gridSize) && Boolean(map?.rooms.length);
  const neighbours =
    map?.rooms.filter(
      room =>
        room.id !== editRoom && map.rooms.some(base => base.id === editRoom && base.neighbours?.includes(room.id)),
    ) ?? [];
  const restrictions =
    map && editTool === 'removeRestriction'
      ? (
          [
            ['noGo', map.noGo],
            ['noMop', map.noMop ?? []],
            ['wall', map.walls],
          ] as const
        ).flatMap(([kind, items]) => items.map((points, index) => ({ kind: kind as RestrictionKind, index, points })))
      : [];
  const removal = restrictions[removeIndex];

  function updateView(next: View, persist = true, retry = false) {
    viewChanges.current++;
    if (persist && viewPath && (!retry || next.changedAt === undefined)) {
      lastChange.current = Math.max(
        lastChange.current + 1,
        Math.floor((performance.timeOrigin + performance.now()) * 1000),
      );
      next = { ...next, changedAt: lastChange.current };
    }
    if (persist && viewPath) {
      dismissView();
      setSaveFailure(current => (current?.key === mapKey ? undefined : current));
      setSavingView(mapKey);
    }
    setSavedView({ key: mapKey, value: next });
    if (!persist || props.readOnly) return;
    try {
      localStorage.setItem(mapKey, JSON.stringify(next));
    } catch {
      /* Browser storage is optional. */
    }
    if (viewPath && props.csrf) {
      if (viewWrite.current?.path !== viewPath) flushView(viewWrite.current?.path);
      else clearTimeout(viewWrite.current.timer);
      const token = crypto.randomUUID();
      pendingViews.current.set(mapKey, token);
      try {
        localStorage.setItem(mapKey + '.pending', token);
      } catch {
        /* Browser storage is optional. */
      }
      viewWrite.current = {
        path: viewPath,
        key: mapKey,
        token,
        view: next,
        csrf: props.csrf,
        timer: setTimeout(() => flushView(viewPath), 500),
      };
    }
  }
  function scaledView(initial: View, next: number, from: Point, to: Point): View {
    const proportion = clamp(next, minZoom, maxZoom);
    const ratio = proportion / initial.zoom;
    const shift = (axis: 0 | 1) =>
      clamp(
        (to[axis] + (size[axis] / 2 + initial.offset[axis] * size[axis] - from[axis]) * ratio - size[axis] / 2) /
          Math.max(1, size[axis]),
        -2,
        2,
      );
    return { ...initial, zoom: proportion, offset: [shift(0), shift(1)] };
  }
  function zoomAt(next: number, anchor: Point) {
    updateView(scaledView(view, next, anchor, anchor));
  }
  useEffect(() => {
    const svg = surface.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (drag.current?.rectangle) return;
      const rect = svg.getBoundingClientRect();
      zoomAt(zoom * Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.035 : event.deltaMode === 2 ? 0.35 : 0.0015)), [
        event.clientX - rect.left,
        event.clientY - rect.top,
      ]);
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- zoom and zoomAt are derived from these on every render.
  }, [map, view, size, viewPending]);

  function rotate(amount: number) {
    updateView({ ...view, rotation: normalize(rotation + amount), offset: [0, 0] });
  }
  function reset() {
    updateView(defaultView);
    try {
      if (!props.readOnly) localStorage.removeItem(legacyKey);
    } catch {
      /* Storage is optional. */
    }
  }
  function toggleFullscreen() {
    const operation = fullscreen ? document.exitFullscreen() : panel.current?.requestFullscreen();
    void operation?.catch(() => undefined);
  }
  function cursor(event: ReactPointer): Point {
    const rect = surface.current!.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  }
  function bounded(point: Point): Point {
    const [x0, y0, x1, y1] = map!.bounds;
    return [clamp(point[0], x0, x1), clamp(point[1], y0, y1)];
  }
  function selection(start: Point, end: Point): Bounds {
    return lineTool ? [...start, ...end] : orderedBounds(start, end);
  }
  function chooseRoom(id: number) {
    const room = map?.rooms.find(item => item.id === id);
    setEditRoom(room?.id ?? 0);
    setOtherRoom(0);
    setEditMark(undefined);
    setEditName(room ? localizedRoom(room, props.demo, t) : '');
  }
  function pointerDown(event: ReactPointer<SVGSVGElement>) {
    if (event.button !== 0) return;
    viewChanges.current++;
    const start = cursor(event);
    if (event.pointerType === 'touch') {
      if (touches.current.size >= 2) return;
      touches.current.set(event.pointerId, start);
      const touch = touchGeometry();
      if (touch) {
        pinch.current = { ...touch, initial: view, latest: view };
        drag.current = null;
        setDraft(undefined);
        setRectangleDraft(undefined);
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }
    }
    if (!event.isPrimary) return;
    const target = event.target as SVGElement;
    const room = Number(target.closest('[data-room-shape]')?.getAttribute('data-room-shape'));
    const handle = target.closest('[data-resize-edge]')?.getAttribute('data-resize-edge');
    const edge = handle == null ? undefined : resizeEdges.find(value => String(value) === handle);
    const area = editableAreas.find(item => item.id === target.closest('[data-area-id]')?.getAttribute('data-area-id'));
    drag.current = {
      start,
      world: bounded(inverse(start)),
      offset,
      room,
      id: event.pointerId,
      rectangle: area
        ? {
            id: area.id,
            operation: edge ?? 'move',
            original: area.bounds,
            limits: area.limits,
            minimumSize: area.minimumSize,
            startWorld: inverse(start),
          }
        : undefined,
    };
    if (area) {
      event.preventDefault();
      setSelectedArea(area.id);
      target.closest<SVGElement>('[tabindex]')?.focus({ preventScroll: true });
    }
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: ReactPointer<SVGSVGElement>) {
    if (touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, cursor(event));
      const gesture = pinch.current;
      const touch = touchGeometry();
      if (gesture && touch) {
        gesture.latest = scaledView(
          gesture.initial,
          (gesture.initial.zoom * touch.span) / gesture.span,
          gesture.center,
          touch.center,
        );
        updateView(gesture.latest, false);
        return;
      }
    }
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    const next = cursor(event);
    if (current.rectangle) {
      const { id, operation, original, limits, minimumSize, startWorld } = current.rectangle;
      const world = inverse(next);
      setRectangleDraft({
        id,
        bounds: editRectangle(
          original,
          operation,
          [world[0] - startWorld[0], world[1] - startWorld[1]],
          limits,
          minimumSize,
        ),
      });
    } else if (drawing) setDraft(selection(current.world, bounded(inverse(next))));
    else if (
      Math.hypot(next[0] - current.start[0], next[1] - current.start[1]) > (props.driveTarget?.selecting ? 5 : 3)
    ) {
      updateView({ ...view, offset: panOffset(current.start, next, current.offset) }, false);
    }
  }
  function pointerEnd(event: ReactPointer<SVGSVGElement>) {
    if (finishTouch(event.pointerId)) return;
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null;
    setDraft(undefined);
    setRectangleDraft(undefined);
    const next = cursor(event);
    if (current.rectangle) {
      if (Math.hypot(next[0] - current.start[0], next[1] - current.start[1]) < 2) return;
      const { id, operation, original, limits, minimumSize, startWorld } = current.rectangle;
      const area = editableAreas.find(
        item =>
          item.id === id &&
          item.bounds.every((value, i) => value === original[i]) &&
          item.limits.every((value, i) => value === limits[i]),
      );
      const world = inverse(next);
      const result = editRectangle(
        original,
        operation,
        [world[0] - startWorld[0], world[1] - startWorld[1]],
        limits,
        minimumSize,
      );
      if (area && result.some((value, index) => value !== original[index])) area.onChange(result);
      return;
    }
    const moved = Math.hypot(next[0] - current.start[0], next[1] - current.start[1]);
    if (selectExclusion && !editTool) {
      const point = bounded(inverse(next));
      if (moved <= 8 && !markAnchor) {
        setMarkAnchor(point);
        return;
      }
      const shape = selection(moved > 8 ? current.world : markAnchor!, point);
      if (shape[2] > shape[0] && shape[3] > shape[1]) {
        setMarkAnchor(undefined);
        props.planArea?.onMark?.(shape);
      }
      return;
    }
    if (!drawing && moved <= 5 && props.driveTarget?.selecting) {
      const point = inverse(next).map(Math.round) as Point;
      const restricted = map?.noGo.some(
        ([x0, y0, x1, y1]) =>
          point[0] >= Math.min(x0, x1) &&
          point[0] <= Math.max(x0, x1) &&
          point[1] >= Math.min(y0, y1) &&
          point[1] <= Math.max(y0, y1),
      );
      props.driveTarget.onPick(current.room !== undefined && current.room > 0 && !restricted ? point : undefined);
      return;
    }
    if (drawing && moved > 8) {
      const shape = selection(current.world, bounded(inverse(next)));
      if (lineTool || (shape[2] > shape[0] && shape[3] > shape[1])) {
        if (editTool) setEditMark(shape);
        else {
          props.addZone?.(shape);
          setSelectedArea(`zone-${zones.length}`);
        }
      }
    } else if (!drawing && moved > 5) {
      updateView({ ...view, offset: panOffset(current.start, next, current.offset) });
    } else if (moved <= 5 && current.room) {
      if (editTool === 'renameRoom' || editTool === 'splitRoom') chooseRoom(current.room);
      else if (editTool === 'mergeRooms') {
        if (editRoom && neighbours.some(room => room.id === current.room)) setOtherRoom(current.room);
        else chooseRoom(current.room);
      } else if (roomNames?.has(current.room)) props.toggleRoom(current.room);
    }
  }
  function rectangleScreenPoints(bounds: Bounds): Point[] {
    const [l, b, r, t] = bounds;
    return (
      [
        [l, b],
        [r, b],
        [r, t],
        [l, t],
      ] as Point[]
    ).map(place);
  }
  function rectangleKey(event: ReactKeyboard<SVGGElement>, area: EditableArea, operation: RectangleOperation) {
    if (drag.current) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      area.onRemove();
      return;
    }
    const delta = rectangleKeyDelta(event.key, event.shiftKey, map?.gridSize ?? 50, transform.scale, inverse);
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const next = editRectangle(area.bounds, operation, delta, area.limits, area.minimumSize);
    if (next.some((value, index) => value !== area.bounds[index])) area.onChange(next);
  }
  function renderRectangleControls(area: EditableArea) {
    const bounds = displayedBounds(area);
    const points = rectangleScreenPoints(bounds);
    return (
      <g
        key={`handles-${area.id}`}
        className="rectangle-controls"
        data-kind={area.id === 'exclusion' ? 'exclusion' : 'zone'}
      >
        <polygon points={points.map(p => p.join(',')).join(' ')} className="rectangle-outline" pointerEvents="none" />
        {resizeEdges.map(edge => {
          const [x, y] = place(edgeCenter(bounds, edge));
          const [cx, cy] = place(edgeCenter(bounds, ((edge + 2) % 4) as ResizeEdge));
          const horizontal = Math.abs(x - cx) > Math.abs(y - cy);
          const label = t(
            horizontal
              ? x < cx
                ? 'planResizeLeft'
                : 'planResizeRight'
              : y < cy
                ? 'planResizeTop'
                : 'planResizeBottom',
          );
          return (
            <g
              key={edge}
              data-area-id={area.id}
              data-resize-edge={edge}
              transform={`translate(${x} ${y})`}
              className="rectangle-handle"
              style={{ cursor: horizontal ? 'ew-resize' : 'ns-resize' }}
              role="button"
              tabIndex={0}
              aria-label={label}
              onKeyDown={event => rectangleKey(event, area, edge)}
            >
              <title>{label}</title>
              <circle r="11" fill="transparent" />
              <rect
                x={horizontal ? -4 : -9}
                y={horizontal ? -9 : -4}
                width={horizontal ? 8 : 18}
                height={horizontal ? 18 : 8}
                rx="3"
              />
            </g>
          );
        })}
      </g>
    );
  }
  function renderRectangleDelete(area: EditableArea) {
    const points = rectangleScreenPoints(displayedBounds(area));
    const right = Math.max(...points.map(point => point[0]));
    const left = Math.min(...points.map(point => point[0]));
    const top = Math.min(...points.map(point => point[1]));
    const bottom = Math.max(...points.map(point => point[1]));
    // Do not pin a floating delete button for a completely off-screen area.
    if (right < 0 || left > size[0] || bottom < 0 || top > size[1]) return null;
    const x = clamp(right + 12, 13, Math.max(13, size[0] - 13));
    const y = clamp(top - 12, 13, Math.max(13, size[1] - 13));
    const removeLabel =
      area.id === 'exclusion' ? t('planRemoveOnMap') : `${t('zoneRemoveOnMap')} ${Number(area.id.slice(5)) + 1}`;
    return (
      <g
        key={`delete-${area.id}`}
        className="rectangle-controls"
        data-kind={area.id === 'exclusion' ? 'exclusion' : 'zone'}
      >
        <g
          data-area-delete={area.id}
          transform={`translate(${x} ${y})`}
          className="rectangle-delete"
          role="button"
          tabIndex={0}
          aria-label={removeLabel}
          onPointerDown={event => event.stopPropagation()}
          onPointerUp={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            if (!drag.current) area.onRemove();
          }}
          onKeyDown={event => {
            if (!['Enter', ' ', 'Delete', 'Backspace'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (!drag.current) area.onRemove();
          }}
        >
          <title>{removeLabel}</title>
          <circle r="12" />
          <X x={-7} y={-7} size={14} strokeWidth={2.5} />
        </g>
      </g>
    );
  }
  /** The middle of two fingers and the distance between them. */
  function touchGeometry() {
    const [a, b, ...others] = touches.current.values();
    if (!a || !b || others.length) return;
    return {
      center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as Point,
      span: Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1])),
    };
  }
  function finishTouch(id: number) {
    if (!touches.current.delete(id) || !pinch.current) return false;
    updateView(pinch.current.latest);
    pinch.current = null;
    return true;
  }
  function panOffset(start: Point, end: Point, original: Point): Point {
    return [
      clamp(original[0] + (end[0] - start[0]) / Math.max(1, size[0]), -2, 2),
      clamp(original[1] + (end[1] - start[1]) / Math.max(1, size[1]), -2, 2),
    ];
  }

  function selectEdit(kind?: CanvasEdit['kind']) {
    setEditTool(kind);
    setEditMark(undefined);
    setDraft(undefined);
    setEditRoom(0);
    setOtherRoom(0);
    setEditName('');
    setRemoveIndex(-1);
    setConfirm(undefined);
  }
  function prepareEdit() {
    if (editTool === 'renameRoom' && editRoom && editName.trim()) {
      setConfirm({ kind: editTool, roomId: editRoom, name: editName.trim() });
    } else if (editTool === 'removeRestriction' && removal) {
      setConfirm({ kind: editTool, restriction: removal.kind, index: removal.index });
    } else if (editTool === 'mergeRooms' && editRoom && otherRoom) {
      setConfirm({ kind: editTool, roomId: editRoom, otherRoomId: otherRoom });
    } else if (editTool === 'splitRoom' && editRoom && editMark) {
      setConfirm({ kind: editTool, roomId: editRoom, points: editMark });
    } else if (editMark) {
      if (editTool === 'wall') setConfirm({ kind: editTool, points: editMark });
      if (editTool === 'noGo' || editTool === 'noMop') setConfirm({ kind: editTool, bounds: editMark });
    }
  }
  async function confirmEdit() {
    if (!confirm || !props.canSave || saving) return;
    setSaving(true);
    try {
      if ((await props.saveEdit(confirm))?.status === 'verified') selectEdit();
      else setConfirm(undefined);
    } finally {
      setSaving(false);
    }
  }

  const tool = (key: TextKey, Icon: typeof Plus, onClick: () => void) => (
    <button type="button" className="icon-button" title={t(key)} aria-label={t(key)} onClick={onClick}>
      <Icon size={toolSize} />
    </button>
  );
  const dock = props.liveDock ? props.liveDock.pose : map?.dock;
  const dockSource = props.liveDock ? 'dockPositionLive' : 'dockPositionSaved';
  const robot =
    props.dockedOnMap && !props.readOnly && !props.drivePreview && props.liveDock?.pose
      ? props.liveDock.pose
      : props.liveProgressStale
        ? undefined
        : (live?.robot ?? (props.drivePreview || props.hideSavedRobot ? undefined : map?.savedRobot));
  const exclusionEditing = rectangleDraft?.id === 'exclusion';
  const displayedZones = zones.map((bounds, index) =>
    rectangleDraft?.id === `zone-${index}` ? rectangleDraft.bounds : bounds,
  );
  const area = drawing ? (draft ?? (editTool ? editMark : undefined)) : undefined;
  const activeRooms = props.scopeLocked ? props.rooms : live?.activeRooms;
  const focused = !editTool && props.cleaningJob && activeRooms?.length ? activeRooms : undefined;
  const selected = editTool
    ? editRoom
      ? [editRoom, ...(otherRoom ? [otherRoom] : [])]
      : noRooms
    : props.cleaningJob
      ? noRooms
      : props.rooms;
  const coverage = editTool ? undefined : live?.coverage;
  const typedPath = Boolean(coverage?.sweep || coverage?.mop);
  const heading = props.readOnly && !props.drivePreview ? 'historyMap' : 'map';
  return (
    <section
      ref={panel}
      className={`map-card panel ${props.drivePreview ? 'drive-preview-map' : props.readOnly ? 'history-map' : ''}`}
      aria-label={t(heading)}
    >
      <div className="map-header">
        <div className="map-title">
          <span className="small-icon">
            <MapIcon size={18} />
          </span>
          <div>
            <h2>{t(heading)}</h2>
            {props.connection && (
              <span className="map-label" data-state={props.connection}>
                <i />
                {t(props.connection)}
              </span>
            )}
            {dock && !demo && !props.readOnly && props.connection && <span className="map-label">{t(dockSource)}</span>}
            {props.savedCatalogue && <span className="map-label">{t('mapCatalogueVerified')}</span>}
          </div>
        </div>
        {props.headerAction}
      </div>
      {props.progress}
      {props.warning}
      {props.liveProgressStale && (
        <p className="map-warning" data-note="true" role="status">
          {t('mapProgressStale')}
        </p>
      )}
      {editTool && map && (
        <div className="map-editor">
          <div className="map-editor-top">
            <div className="segments" role="group" aria-label={t('editTools')}>
              {(['renameRoom', 'noGo', 'noMop', 'wall', 'removeRestriction'] as const).map(kind => (
                <button type="button" key={kind} aria-pressed={editTool === kind} onClick={() => selectEdit(kind)}>
                  {t(kind)}
                </button>
              ))}
              {topological && (
                <button type="button" aria-pressed={editTool === 'splitRoom'} onClick={() => selectEdit('splitRoom')}>
                  {t('splitRoom')}
                </button>
              )}
              {topological && map.rooms.some(room => room.neighbours?.length) && (
                <button type="button" aria-pressed={editTool === 'mergeRooms'} onClick={() => selectEdit('mergeRooms')}>
                  {t('mergeRooms')}
                </button>
              )}
            </div>
            <button type="button" className="text-button" onClick={() => selectEdit()}>
              {t('cancelEdit')}
            </button>
          </div>
          <div className="map-editor-fields">
            {editTool === 'renameRoom' || editTool === 'splitRoom' || editTool === 'mergeRooms' ? (
              <>
                <select
                  aria-label={t('pickRoom')}
                  value={editRoom}
                  onChange={event => chooseRoom(Number(event.target.value))}
                >
                  <option value="0">{t('pickRoom')}</option>
                  {map.rooms.map(room => (
                    <option key={room.id} value={room.id}>
                      {localizedRoom(room, props.demo, t)}
                    </option>
                  ))}
                </select>
                {editTool === 'renameRoom' ? (
                  <input
                    aria-label={t('roomName')}
                    placeholder={t('roomName')}
                    dir="auto"
                    maxLength={32}
                    value={editName}
                    disabled={!editRoom}
                    onChange={event => setEditName(event.target.value)}
                  />
                ) : editTool === 'splitRoom' ? (
                  <span className="editor-hint">{t('splitRoomDraw')}</span>
                ) : (
                  <select
                    aria-label={t('pickNeighbour')}
                    value={otherRoom}
                    disabled={!neighbours.length}
                    onChange={event => setOtherRoom(Number(event.target.value))}
                  >
                    <option value="0">{t('pickNeighbour')}</option>
                    {neighbours.map(room => (
                      <option key={room.id} value={room.id}>
                        {localizedRoom(room, props.demo, t)}
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : editTool === 'removeRestriction' ? (
              <select
                aria-label={t('pickRestriction')}
                value={removeIndex}
                onChange={event => setRemoveIndex(Number(event.target.value))}
              >
                <option value="-1">{t(restrictions.length ? 'pickRestriction' : 'noRestrictions')}</option>
                {restrictions.map((item, index) => (
                  <option key={item.kind + item.index} value={index}>
                    {t(item.kind)} · {item.index + 1}
                  </option>
                ))}
              </select>
            ) : (
              <span className="editor-hint">{t(editTool === 'wall' ? 'wallDraw' : 'drawRestriction')}</span>
            )}
            <button
              type="button"
              className="primary-button"
              onClick={prepareEdit}
              disabled={
                !props.canSave ||
                saving ||
                (editTool === 'renameRoom'
                  ? !editRoom || !editName.trim()
                  : editTool === 'removeRestriction'
                    ? !removal
                    : editTool === 'mergeRooms'
                      ? !editRoom || !otherRoom
                      : !editMark)
              }
            >
              {t('saveEdit')}
            </button>
          </div>
          {!props.canSave && <p className="info-copy">{t('editWhenIdle')}</p>}
        </div>
      )}
      <div
        ref={stage}
        className={`map-stage ${drawing ? 'drawing' : ''}`}
        data-picking={props.driveTarget?.selecting || undefined}
      >
        {(props.metrics || (map && typedPath)) && (
          <div className="map-overlay">
            {props.metrics}
            {map && typedPath && (
              <div className="map-legend">
                {coverage?.sweep && (
                  <span>
                    <i className="legend-sweep" />
                    {t('sweep')}
                  </span>
                )}
                {coverage?.mop && (
                  <span>
                    <i className="legend-mop" />
                    {t('mop')}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        {!map || !measuredSize || viewPending ? (
          <div className="empty map-empty">
            <ScanLine size={36} />
            <p role="status">
              {t(
                props.mapState === 'failed'
                  ? 'mapLoadFailed'
                  : viewPending || (map && !measuredSize) || props.mapState === 'loading'
                    ? 'mapLoading'
                    : 'mapEmpty',
              )}
            </p>
            {props.mapState === 'failed' && (
              <button type="button" className="secondary-button" onClick={props.retryMap}>
                {t('retry')}
              </button>
            )}
          </div>
        ) : (
          <>
            <button
              type="button"
              className="orientation"
              dir="ltr"
              title={t('resetAngle')}
              aria-label={`${t('resetAngle')} · ${angle}°`}
              onClick={() => updateView({ ...view, rotation: 0 })}
            >
              <span aria-hidden="true">↑</span>
              <b>{angle}°</b>
            </button>
            <svg
              ref={surface}
              className="map-canvas"
              role={selectRooms || editableAreas.length ? 'group' : 'img'}
              aria-label={t(heading)}
              direction="ltr"
              onPointerDown={pointerDown}
              onPointerMove={pointerMove}
              onPointerUp={pointerEnd}
              onPointerCancel={event => {
                if (finishTouch(event.pointerId) || drag.current?.id === event.pointerId) {
                  drag.current = null;
                  setDraft(undefined);
                  setRectangleDraft(undefined);
                }
              }}
              onLostPointerCapture={event => {
                if (drag.current?.id === event.pointerId) {
                  drag.current = null;
                  touches.current.delete(event.pointerId);
                  setDraft(undefined);
                  setRectangleDraft(undefined);
                }
              }}
            >
              <g transform={transform.svg}>
                <BaseMap
                  map={map}
                  selected={selected}
                  focused={focused}
                  demo={demo}
                  roomNames={roomNames}
                  rooms={selectRooms ? props.rooms : undefined}
                  toggleRoom={props.toggleRoom}
                />
                {removal &&
                  (removal.kind === 'wall' ? (
                    <line
                      x1={removal.points[0]}
                      y1={removal.points[1]}
                      x2={removal.points[2]}
                      y2={removal.points[3]}
                      className="wall-draft"
                      pointerEvents="none"
                    />
                  ) : (
                    <rect
                      x={removal.points[0]}
                      y={removal.points[1]}
                      width={removal.points[2] - removal.points[0]}
                      height={removal.points[3] - removal.points[1]}
                      className="zone-draft"
                      pointerEvents="none"
                    />
                  ))}
                {typedPath && (
                  <g pointerEvents="none">
                    <defs>
                      <clipPath id={floorClip}>
                        {map.shapes
                          .filter(shape => shape.id > 0)
                          .map(shape => (
                            <path key={shape.id} d={shape.d} />
                          ))}
                      </clipPath>
                    </defs>
                    {coverage?.mop && (
                      <path
                        d={coverage.mop}
                        className="mop-coverage"
                        clipPath={`url(#${floorClip})`}
                        strokeWidth={4 * (map.gridSize ?? 50)}
                      />
                    )}
                    {coverage?.sweep && <path d={coverage.sweep} className="clean-path sweep-coverage" />}
                  </g>
                )}
                {!editTool && !typedPath && live?.path && (
                  <path d={live.path} className="clean-path" pointerEvents="none" />
                )}
                {selectExclusion && markAnchor && (
                  <circle
                    cx={markAnchor[0]}
                    cy={markAnchor[1]}
                    r={map.gridSize ?? 50}
                    fill="#ef4444"
                    stroke="white"
                    strokeWidth={12}
                    pointerEvents="none"
                  />
                )}
                {!exclusionEditing && props.planArea?.path && (
                  <path d={props.planArea.path} className="plan-coverage" pointerEvents="none" />
                )}
                {!exclusionEditing && props.planArea?.exclusion && (
                  <rect
                    x={props.planArea.exclusion[0]}
                    y={props.planArea.exclusion[1]}
                    width={props.planArea.exclusion[2] - props.planArea.exclusion[0]}
                    height={props.planArea.exclusion[3] - props.planArea.exclusion[1]}
                    className="zone-draft plan-exclusion"
                    pointerEvents="none"
                  />
                )}
                {!editTool &&
                  props.activeZones?.map((bounds, index) => (
                    <rect
                      key={index}
                      x={bounds[0]}
                      y={bounds[1]}
                      width={bounds[2] - bounds[0]}
                      height={bounds[3] - bounds[1]}
                      className="zone-draft active-zone"
                      pointerEvents="none"
                    />
                  ))}
                {displayedZones.map((bounds, index) => (
                  <rect
                    key={index}
                    x={bounds[0]}
                    y={bounds[1]}
                    width={bounds[2] - bounds[0]}
                    height={bounds[3] - bounds[1]}
                    className="zone-draft selected-zone"
                    pointerEvents="none"
                  />
                ))}
                {area &&
                  (lineTool ? (
                    <line
                      x1={area[0]}
                      y1={area[1]}
                      x2={area[2]}
                      y2={area[3]}
                      className="wall-draft"
                      pointerEvents="none"
                    />
                  ) : (
                    <rect
                      x={area[0]}
                      y={area[1]}
                      width={area[2] - area[0]}
                      height={area[3] - area[1]}
                      className={
                        editTool === 'noGo'
                          ? 'no-go zone-edit-draft'
                          : editTool === 'noMop'
                            ? 'no-mop zone-edit-draft'
                            : props.planArea
                              ? 'zone-draft plan-exclusion'
                              : 'zone-draft'
                      }
                      pointerEvents="none"
                    />
                  ))}
              </g>
              <g pointerEvents="none">
                {displayedZones.map((bounds, index) => (
                  <g
                    key={index}
                    className="zone-number"
                    transform={`translate(${place([(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2]).join(' ')})`}
                  >
                    <circle r="10" />
                    <text textAnchor="middle" y="4">
                      {index + 1}
                    </text>
                  </g>
                ))}
                {map.rooms.map(room => {
                  const [x, y] = place(room.center);
                  const Icon = roomIcons[(room.id - 1) % roomIcons.length] ?? DoorOpen;
                  const order = editTool ? 0 : (focused ?? selected).indexOf(room.id) + 1;
                  const label = localizedRoom(room, props.demo, t);
                  return (
                    <g
                      key={room.id}
                      transform={`translate(${x} ${y})`}
                      className="room-label"
                      data-muted={(focused && !focused.includes(room.id)) || undefined}
                    >
                      {size[0] > 400 && <Icon x={-8} y={-23} size={16} />}
                      <text
                        className="room-name"
                        textAnchor="middle"
                        direction={/^[^\p{L}]*[\u0590-\u08FF]/u.test(label) ? 'rtl' : 'ltr'}
                        unicodeBidi="plaintext"
                        y={size[0] > 400 ? 9 : 4}
                      >
                        {label}
                      </text>
                      {order > 0 && (
                        <g transform="translate(0 24)">
                          <circle r="8" />
                          <text y="3.5" textAnchor="middle">
                            {order}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
                {dock && (
                  <g
                    transform={`translate(${place([dock.x, dock.y]).join(' ')}) rotate(${angle + 90 - dock.angle})`}
                    data-source={props.liveDock ? 'live' : 'saved'}
                    className="dock-marker"
                  >
                    <title>{t(dockSource)}</title>
                    <rect x="-13" y="-5" width="26" height="13" rx="4" />
                    <path d="M-4 3H4" />
                  </g>
                )}
                {props.driveTarget?.point && (
                  <g
                    className="drive-target-marker"
                    transform={`translate(${place(props.driveTarget.point).join(' ')})`}
                  >
                    <circle r="11" />
                    <path d="M-16 0H-7M7 0H16M0 -16V-7M0 7V16" />
                    <circle r="3" />
                  </g>
                )}
                {robot && (
                  <g
                    transform={`translate(${place([robot.x, robot.y]).join(' ')}) rotate(${angle + 90 - robot.angle})`}
                    className="robot-marker"
                  >
                    <circle r="11" />
                    <circle r="7" />
                    <path d="M0 -8L-2.5 -4H2.5Z" />
                  </g>
                )}
              </g>
              {editableAreas.map(area => {
                const bounds = displayedBounds(area);
                const points = rectangleScreenPoints(bounds);
                return (
                  <g
                    key={area.id}
                    data-area-id={area.id}
                    data-area-body={area.id}
                    className="rectangle-body"
                    role="button"
                    tabIndex={0}
                    aria-label={area.label}
                    aria-pressed={selectedRectangle?.id === area.id}
                    onFocus={() => setSelectedArea(area.id)}
                    onKeyDown={event => rectangleKey(event, area, 'move')}
                  >
                    <title>{area.label}</title>
                    <polygon points={points.map(p => p.join(',')).join(' ')} fill="transparent" />
                  </g>
                );
              })}
              {selectedRectangle && renderRectangleControls(selectedRectangle)}
              {editableAreas.filter(area => area.id !== selectedRectangle?.id).map(renderRectangleDelete)}
              {selectedRectangle && renderRectangleDelete(selectedRectangle)}
            </svg>
            <div className="map-tools" aria-label={t('floorControls')} dir="ltr">
              <div>
                {tool('zoomIn', Plus, () => zoomAt(zoom * 1.24, [size[0] / 2, size[1] / 2]))}
                {tool('zoomOut', Minus, () => zoomAt(zoom / 1.24, [size[0] / 2, size[1] / 2]))}
              </div>
              <div>
                {tool('rotateRight', RotateCw, () => rotate(90))}
                {tool('rotateLeft', RotateCcw, () => rotate(-90))}
              </div>
              <div>
                {tool('resetZoom', LocateFixed, () => updateView({ ...view, zoom: 1, offset: [0, 0] }))}
                {tool('reset', Undo2, reset)}
              </div>
              {!props.drivePreview && document.fullscreenEnabled && (
                <div>
                  {tool(
                    fullscreen ? 'exitFullscreen' : 'fullscreen',
                    fullscreen ? Minimize2 : Maximize2,
                    toggleFullscreen,
                  )}
                </div>
              )}
            </div>
          </>
        )}
        {!props.readOnly && newerView && (
          <div className="map-view-notice">
            <span role="status">{t(newerView.conflict ? 'viewConflict' : 'viewNewer')}</span>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                updateView(newerView.value, false);
                dismissView();
              }}
            >
              {t('applyNewerView')}
            </button>
            {newerView.conflict && (
              <button type="button" className="text-button" onClick={() => updateView(view)}>
                {t('saveCurrentView')}
              </button>
            )}
          </div>
        )}
      </div>
      {!props.readOnly && (
        <div className="map-footer">
          <div className="map-footer-info">
            {savingView === mapKey && <span role="status">{t('viewSaving')}</span>}
            {saveFailure?.key === mapKey && (
              <button
                type="button"
                className="text-button"
                title={
                  saveFailure.status === undefined
                    ? t('mapPreferenceUnconfirmed')
                    : `${t('mapPreferenceRejected')} (HTTP ${saveFailure.status})`
                }
                onClick={() => updateView(view, true, true)}
              >
                {t('retryMapPreference')}
                {saveFailure.status !== undefined && <bdi> (HTTP {saveFailure.status})</bdi>}
              </button>
            )}
            {map && props.mapState && (
              <span className="map-stale" role="status">
                {t('mapStale')}
              </span>
            )}
            {map && props.mapState === 'failed' && (
              <button type="button" className="text-button" onClick={props.retryMap}>
                {t('retry')}
              </button>
            )}
            {props.updated && (
              <span>
                {t('lastUpdate')} · <time dir="ltr">{props.updated}</time>
              </span>
            )}
            {!editTool && selectZones && map && (
              <span>{t(zones.length >= maxCleaningZones ? 'zoneLimit' : 'draw')}</span>
            )}
            {!editTool && selectZones && zones.length > 0 && <span>{t('zoneEditHint')}</span>}
            {!editTool && selectZones && zones.length > 0 && (
              <>
                <span className="zone-selection-count">
                  {zones.length}/{maxCleaningZones} {t('selected')}
                </span>
                <div className="zone-selection-list" role="group" aria-label={t('zoneSelected')}>
                  {zones.map((_, index) => (
                    <button
                      key={index}
                      type="button"
                      className="zone-remove"
                      aria-label={`${t('removeZone')} ${index + 1}`}
                      title={`${t('removeZone')} ${index + 1}`}
                      onClick={() => removeEditableZone(index)}
                    >
                      {index + 1} <span aria-hidden="true">×</span>
                    </button>
                  ))}
                </div>
                <button type="button" className="text-button" onClick={props.clearZones}>
                  {t('clear')}
                </button>
              </>
            )}
            {!editTool && scope === 'rooms' && props.rooms.length > 0 && (
              <b>
                {props.rooms.length} {t('selected')}
              </b>
            )}
          </div>
          <div className="map-footer-actions">
            {props.connect}
            {!editTool && props.maps.length > 1 && (
              <label className="floor-picker">
                <Layers size={15} />
                <select
                  aria-label={t('floor')}
                  value={props.mapId}
                  onChange={event => props.setMapId(event.target.value)}
                >
                  {props.maps.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {props.demo && mapNames[id] ? t(mapNames[id]) : name}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} />
              </label>
            )}
            <div className="map-edit-actions">
              {props.driveAction}
              {!editTool && props.canEdit && (
                <button
                  type="button"
                  className="secondary-button edit-map-button"
                  onClick={() => selectEdit('renameRoom')}
                >
                  <PencilLine size={15} />
                  {t('editMap')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {confirm && (
        <Modal
          title={t('confirmEdit')}
          closeLabel={t('close')}
          close={() => {
            if (!saving) setConfirm(undefined);
          }}
        >
          <div className="edit-confirm">
            <p>{t(props.demo ? 'demoEditCopy' : 'liveEditCopy')}</p>
            {(confirm.kind === 'mergeRooms' || confirm.kind === 'splitRoom') && <p>{t('topologyConfirmation')}</p>}
            <strong>
              {confirm.kind === 'renameRoom'
                ? confirm.name
                : confirm.kind === 'removeRestriction'
                  ? `${t(confirm.kind)} · ${t(confirm.restriction)} ${confirm.index + 1}`
                  : t(confirm.kind)}
            </strong>
            <div className="edit-confirm-actions">
              <button
                type="button"
                className="primary-button"
                disabled={saving || !props.canSave}
                onClick={() => void confirmEdit()}
              >
                {t('saveEdit')}
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={saving}
                onClick={() => setConfirm(undefined)}
              >
                {t('cancelEdit')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
