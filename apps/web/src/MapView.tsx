import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointer, ReactNode } from 'react';
import { Armchair, Bath, BedDouble, ChevronDown, DoorOpen, Laptop, Layers, LocateFixed,
  Map as MapIcon, Minus, PencilLine, Plus, RotateCcw, RotateCw, ScanLine, Soup, Utensils } from 'lucide-react';
import type { Bounds, MapData, MapEdit, MapLive, Point } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { mapTransform, normalize, orderedBounds } from '../../../packages/map-renderer/transform';
import { demoRoomKeys } from './demo';
import { Modal } from './Modal';

export type Scope = 'all' | 'rooms' | 'zone';
type Props = {
  map?: MapData; live?: MapLive; deviceId: string; demo: boolean; scope: Scope; cleaningJob?: boolean;
  rooms: number[]; zone?: Bounds; toggleRoom: (id: number) => void; setZone: (zone?: Bounds) => void;
  maps: { id: string; name: string }[]; mapId: string; setMapId: (id: string) => void;
  connection?: TextKey; metrics?: ReactNode; headerAction?: ReactNode; connect?: ReactNode; warning?: ReactNode; updated?: string; readOnly?: boolean;
  canEdit: boolean; canSave: boolean; saveEdit: (edit: MapEdit) => Promise<boolean>;
  t: (key: TextKey) => string;
};
const palette = [
  ['#c3dfd1', '#93bba9'], ['#c5dce7', '#a3bfcb'], ['#e1d6eb', '#c5b3d7'],
  ['#dce6c6', '#b8c8a7'], ['#edddc4', '#cbb99b'], ['#dae3dd', '#b8c7bd'], ['#d1e4e6', '#a6c3c7'],
];
const roomIcons = [Armchair, Soup, Utensils, BedDouble, Laptop, DoorOpen, Bath];
const mapNames: Record<string, TextKey> = { main: 'floor', upper: 'upperFloor' };
const toolSize = 17;
const minZoom = .65;
const maxZoom = 4;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const colorFor = (id: number) => palette[((id - 1) % palette.length + palette.length) % palette.length];

type View = { zoom: number; offset: Point; rotation: number };
const defaultView: View = { zoom: 1, offset: [0, 0], rotation: 0 };
function readView(key: string, legacy: string): View {
  try {
    const rotation = Number(localStorage.getItem(legacy) ?? 0);
    const raw: Partial<View> | null = JSON.parse(localStorage.getItem(key) ?? 'null');
    const angle = raw?.rotation ?? rotation;
    const offset = raw?.offset;
    return {
      rotation: Number.isFinite(angle) ? normalize(angle) : 0,
      zoom: Number.isFinite(raw?.zoom) ? clamp(raw!.zoom!, minZoom, maxZoom) : 1,
      offset: Array.isArray(offset) && offset.length === 2 && offset.every(n => typeof n === 'number' && Number.isFinite(n))
        ? [clamp(offset[0], -2, 2), clamp(offset[1], -2, 2)] : [0, 0],
    };
  } catch { return defaultView; }
}

export function localizedRoom(room: MapData['rooms'][number], demo: boolean, t: Props['t']) {
  if (demo && room.type !== 0) return t(demoRoomKeys[room.id]);
  const keys: Record<string, TextKey> = {
    'Living Room': 'living', 'Primary Bedroom': 'masterBedroom', Study: 'study',
    Kitchen: 'kitchen', 'Dining Hall': 'dining', Bathroom: 'bathroom', Balcony: 'balcony',
    Corridor: 'corridor', 'Utility Room': 'utility', 'Recreation Area': 'recreation',
    'Secondary Bedroom': 'secondaryBedroom', Closet: 'closet', Office: 'study',
  };
  const number = room.nameIndex && room.nameIndex > 0 ? ` ${room.nameIndex + 1}` : '';
  const key = room.type && keys[number ? room.name.slice(0, -number.length) : room.name];
  return key ? t(key) + number : room.name;
}

const noRooms: number[] = [];
const BaseMap = memo(function BaseMap({ map, selected, focused, demo }: {
  map: MapData; selected: number[]; focused?: number[]; demo: boolean;
}) {
  return <>
    {map.shapes.map(({ id, d }) => {
      const [fill, stroke] = colorFor(id);
      const picked = selected.includes(id);
      const state = id && focused ? focused.includes(id) ? 'active' : 'muted' : undefined;
      const outline = picked ? '#4680b2' : state === 'muted' ? '#c6ccd4' : stroke;
      return <path data-room-shape={id} key={id} d={d} fill={id ? fill : '#aebcb5'} stroke={id && demo ? outline : undefined}
        strokeWidth={picked ? 2 : 1.5} vectorEffect="non-scaling-stroke" data-selected={picked || undefined}
        data-room-state={state}
        className="room-shape" />;
    })}
    {demo && map.id === 'main' && <g className="furniture" fill="none" strokeWidth="2.5" pointerEvents="none">
      <rect x="121" y="184" width="33" height="113" rx="9"/><path d="M130 187V293 M130 223H154 M130 260H154"/>
      <rect x="212" y="257" width="108" height="34" rx="6"/><path d="M254 259V289 M284 259V289"/>
      <rect x="526" y="240" width="99" height="18" rx="3"/><path d="M601 242V255 M570 242V255"/>
      <rect x="578" y="61" width="112" height="77" rx="7"/><path d="M578 109H690 M590 113H626V131H590Z M641 113H677V131H641Z"/>
      <rect x="124" y="491" width="70" height="48" rx="17"/><path d="M138 487V477H181V487"/>
      <rect x="687" y="484" width="52" height="32" rx="4"/><rect x="713" y="230" width="28" height="39" rx="8"/>
    </g>}
    <g pointerEvents="none">
      {map.carpet.map(([x, y, x1, y1], i) => <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="carpet"/>)}
      {map.noGo.map(([x, y, x1, y1], i) => <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-go"/>)}
      {map.noMop?.map(([x, y, x1, y1], i) => <rect key={i} x={x} y={y} width={x1 - x} height={y1 - y} className="no-mop"/>)}
      {map.walls.map(([x1, y1, x2, y2], i) => <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} className="virtual-wall"/>)}
    </g>
  </>;
});

export function MapView(props: Props) {
  const { map, live, scope, t } = props;
  const surface = useRef<SVGSVGElement>(null);
  const floorClip = useId();
  const [size, setSize] = useState<Point>([640, 510]);
  const legacyKey = `dreame.rotation.${props.deviceId}.${props.mapId}`;
  const mapKey = `dreame.mapView.${props.deviceId}.${props.mapId}`;
  const [savedView, setSavedView] = useState(() => ({ key: mapKey, value: props.readOnly ? defaultView : readView(mapKey, legacyKey) }));
  const view = savedView.key === mapKey ? savedView.value : props.readOnly ? defaultView : readView(mapKey, legacyKey);
  const { zoom, rotation, offset } = view;
  const pan: Point = [offset[0] * size[0], offset[1] * size[1]];
  const [draft, setDraft] = useState<Bounds>();
  const [editTool, setEditTool] = useState<MapEdit['kind']>();
  const [editRoom, setEditRoom] = useState(0);
  const [editName, setEditName] = useState('');
  const [editMark, setEditMark] = useState<Bounds>();
  const [confirm, setConfirm] = useState<MapEdit>();
  const [saving, setSaving] = useState(false);
  const drag = useRef<{ start: Point; world: Point; offset: Point; room?: number; id: number }>(null);

  useEffect(() => {
    setDraft(undefined);
    drag.current = null;
  }, [mapKey]);
  useEffect(() => {
    if (!surface.current) return;
    const observer = new ResizeObserver(([entry]) => setSize([entry.contentRect.width, entry.contentRect.height]));
    observer.observe(surface.current);
    return () => observer.disconnect();
  }, [Boolean(map)]);
  useEffect(() => {
    setEditTool(undefined); setConfirm(undefined); setEditMark(undefined);
    setEditRoom(0); setEditName('');
  }, [mapKey, map?.revision]);

  const angle = normalize((map?.rotation ?? 0) + rotation);
  const bounds = map?.contentBounds ?? map?.bounds;
  const transform = useMemo(() => mapTransform(bounds ?? [0, 0, 1, 1], angle, size, zoom, [offset[0] * size[0], offset[1] * size[1]]),
    [bounds, angle, size, zoom, offset]);
  const place = transform.worldToScreen;
  const inverse = transform.screenToWorld;
  const drawing = !!editTool && editTool !== 'renameRoom' || !editTool && scope === 'zone';

  function updateView(next: View, persist = true) {
    setSavedView({ key: mapKey, value: next });
    if (persist && !props.readOnly) localStorage.setItem(mapKey, JSON.stringify(next));
  }
  function zoomAt(next: number, anchor: Point) {
    next = clamp(next, minZoom, maxZoom);
    const ratio = next / zoom;
    updateView({ ...view, zoom: next, offset: [
      clamp((anchor[0] + (size[0] / 2 + pan[0] - anchor[0]) * ratio - size[0] / 2) / Math.max(1, size[0]), -2, 2),
      clamp((anchor[1] + (size[1] / 2 + pan[1] - anchor[1]) * ratio - size[1] / 2) / Math.max(1, size[1]), -2, 2),
    ] });
  }
  useEffect(() => {
    const svg = surface.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      zoomAt(zoom * Math.exp(-event.deltaY * (event.deltaMode === 1 ? .035 : event.deltaMode === 2 ? .35 : .0015)),
        [event.clientX - rect.left, event.clientY - rect.top]);
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
  }, [map, view, size]);

  function rotate(amount: number) {
    updateView({ ...view, rotation: normalize(rotation + amount), offset: [0, 0] });
  }
  function reset() {
    updateView(defaultView);
    if (!props.readOnly) localStorage.removeItem(legacyKey);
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
    return editTool === 'wall' ? [...start, ...end] : orderedBounds(start, end);
  }
  function chooseRoom(id: number) {
    const room = map?.rooms.find(item => item.id === id);
    setEditRoom(room?.id ?? 0);
    setEditName(room ? localizedRoom(room, props.demo, t) : '');
  }
  function pointerDown(event: ReactPointer<SVGSVGElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    const start = cursor(event);
    const target = event.target as SVGElement;
    const room = Number(target.closest('[data-room-shape]')?.getAttribute('data-room-shape'));
    drag.current = { start, world: bounded(inverse(start)), offset, room, id: event.pointerId };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: ReactPointer<SVGSVGElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    const next = cursor(event);
    if (drawing) setDraft(selection(current.world, bounded(inverse(next))));
    else if (Math.hypot(next[0] - current.start[0], next[1] - current.start[1]) > 3) {
      updateView({ ...view, offset: panOffset(current.start, next, current.offset) }, false);
    }
  }
  function pointerEnd(event: ReactPointer<SVGSVGElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null; setDraft(undefined);
    const next = cursor(event);
    const moved = Math.hypot(next[0] - current.start[0], next[1] - current.start[1]);
    if (drawing && moved > 8) {
      const shape = selection(current.world, bounded(inverse(next)));
      if (editTool === 'wall' || shape[2] > shape[0] && shape[3] > shape[1]) {
        if (editTool) setEditMark(shape);
        else props.setZone(shape);
      }
    } else if (!drawing && moved > 5) {
      updateView({ ...view, offset: panOffset(current.start, next, current.offset) });
    } else if (moved <= 5 && current.room) {
      if (editTool === 'renameRoom') chooseRoom(current.room);
      else if (!editTool && scope === 'rooms') props.toggleRoom(current.room);
    }
  }
  function panOffset(start: Point, end: Point, original: Point): Point {
    return [
      clamp(original[0] + (end[0] - start[0]) / Math.max(1, size[0]), -2, 2),
      clamp(original[1] + (end[1] - start[1]) / Math.max(1, size[1]), -2, 2),
    ];
  }

  function selectEdit(kind?: MapEdit['kind']) {
    setEditTool(kind); setEditMark(undefined); setDraft(undefined);
    setEditRoom(0); setEditName(''); setConfirm(undefined);
  }
  function prepareEdit() {
    if (editTool === 'renameRoom' && editRoom && editName.trim()) {
      setConfirm({ kind: editTool, roomId: editRoom, name: editName.trim() });
    } else if (editTool && editTool !== 'renameRoom' && editMark) {
      setConfirm(editTool === 'wall' ? { kind: editTool, points: editMark } : { kind: editTool, bounds: editMark });
    }
  }
  async function confirmEdit() {
    if (!confirm || !props.canSave || saving) return;
    setSaving(true);
    try {
      if (await props.saveEdit(confirm)) selectEdit();
      else setConfirm(undefined);
    } finally {
      setSaving(false);
    }
  }

  const tool = (key: TextKey, Icon: typeof Plus, onClick: () => void) =>
    <button type="button" className="icon-button" title={t(key)} aria-label={t(key)} onClick={onClick}><Icon size={toolSize}/></button>;
  const robot = live?.robot ?? map?.savedRobot;
  const dock = map?.dock;
  const area = drawing ? draft ?? (editTool ? editMark : props.zone) : undefined;
  const focused = !editTool && props.cleaningJob && live?.activeRooms.length ? live.activeRooms : undefined;
  const selected = editTool ? editRoom ? [editRoom] : noRooms : props.cleaningJob ? noRooms : props.rooms;
  const coverage = editTool ? undefined : live?.coverage;
  const typedPath = Boolean(coverage?.sweep || coverage?.mop);
  const heading = props.readOnly ? 'historyMap' : 'map';
  return <section className={`map-card panel ${props.readOnly ? 'history-map' : ''}`} aria-label={t(heading)}>
    <div className="map-header">
      <div className="map-title"><span className="small-icon"><MapIcon size={18}/></span>
        <div><h2>{t(heading)}</h2>{props.connection && <span className="map-label" data-state={props.connection}><i/>{t(props.connection)}</span>}</div>
      </div>
      {props.headerAction}
    </div>
    {props.warning}
    {editTool && map && <div className="map-editor">
      <div className="map-editor-top">
        <div className="segments" role="group" aria-label={t('editTools')}>
          {(['renameRoom', 'noGo', 'noMop', 'wall'] as const).map(kind =>
            <button type="button" key={kind} aria-pressed={editTool === kind} onClick={() => selectEdit(kind)}>{t(kind)}</button>)}
        </div>
        <button type="button" className="text-button" onClick={() => selectEdit()}>{t('cancelEdit')}</button>
      </div>
      <div className="map-editor-fields">
        {editTool === 'renameRoom' ? <>
          <select aria-label={t('pickRoom')} value={editRoom} onChange={event => chooseRoom(Number(event.target.value))}>
            <option value="0">{t('pickRoom')}</option>
            {map.rooms.map(room => <option key={room.id} value={room.id}>{localizedRoom(room, props.demo, t)}</option>)}
          </select>
          <input aria-label={t('roomName')} placeholder={t('roomName')} dir="auto" maxLength={32} value={editName}
            disabled={!editRoom} onChange={event => setEditName(event.target.value)}/>
        </> : <span className="editor-hint">{t(editTool === 'wall' ? 'wallDraw' : 'drawRestriction')}</span>}
        <button type="button" className="primary-button" onClick={prepareEdit} disabled={!props.canSave || saving ||
          (editTool === 'renameRoom' ? !editRoom || !editName.trim() : !editMark)}>{t('saveEdit')}</button>
      </div>
      {!props.canSave && <p className="info-copy">{t('editWhenIdle')}</p>}
    </div>}
    <div className={`map-stage ${drawing ? 'drawing' : ''}`}>
      {(props.metrics || (map && typedPath)) && <div className="map-overlay">
        {props.metrics}
        {map && typedPath && <div className="map-legend">
          {coverage?.sweep && <span><i className="legend-sweep"/>{t('sweep')}</span>}
          {coverage?.mop && <span><i className="legend-mop"/>{t('mop')}</span>}
        </div>}
      </div>}
      {!map ? <div className="empty map-empty"><ScanLine size={36}/><p>{t('mapEmpty')}</p></div> : <>
        <div className="orientation" dir="ltr"><span>↑</span><b>{angle}°</b></div>
        <svg ref={surface} className="map-canvas" role="img" aria-label={t(heading)} direction="ltr"
          onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerEnd}
          onPointerCancel={() => { drag.current = null; setDraft(undefined); }}>
          <g transform={transform.svg}>
            <BaseMap map={map} selected={selected} focused={focused} demo={props.demo}/>
            {typedPath && <g pointerEvents="none">
              <defs><clipPath id={floorClip}>
                {map.shapes.filter(shape => shape.id > 0).map(shape => <path key={shape.id} d={shape.d}/>)}
              </clipPath></defs>
              {coverage?.mop && <path d={coverage.mop} className="mop-coverage" clipPath={`url(#${floorClip})`}
                strokeWidth={4 * (map.gridSize ?? 50)}/>}
              {coverage?.sweep && <path d={coverage.sweep} className="clean-path sweep-coverage"/>}
            </g>}
            {!editTool && !typedPath && live?.path && <path d={live.path} className="clean-path" pointerEvents="none"/>}
            {area && (editTool === 'wall'
              ? <line x1={area[0]} y1={area[1]} x2={area[2]} y2={area[3]} className="wall-draft" pointerEvents="none"/>
              : <rect x={area[0]} y={area[1]} width={area[2] - area[0]} height={area[3] - area[1]} className={
                editTool === 'noGo' ? 'no-go zone-edit-draft' : editTool === 'noMop' ? 'no-mop zone-edit-draft' : 'zone-draft'
              } pointerEvents="none"/>)}
          </g>
          <g pointerEvents="none">
            {map.rooms.map(room => {
              const [x, y] = place(room.center);
              const Icon = roomIcons[(room.id - 1) % roomIcons.length] ?? DoorOpen;
              const order = editTool ? 0 : (focused ?? selected).indexOf(room.id) + 1;
              const label = localizedRoom(room, props.demo, t);
              return <g key={room.id} transform={`translate(${x} ${y})`} className="room-label"
                data-muted={focused && !focused.includes(room.id) || undefined}>
                {size[0] > 400 && <Icon x={-8} y={-23} size={16}/>}
                <text className="room-name" textAnchor="middle" direction={/^[^\p{L}]*[\u0590-\u08FF]/u.test(label) ? 'rtl' : 'ltr'}
                  unicodeBidi="plaintext" y={size[0] > 400 ? 9 : 4}>{label}</text>
                {order > 0 && <g transform="translate(0 24)"><circle r="8"/><text y="3.5" textAnchor="middle">{order}</text></g>}
              </g>;
            })}
            {dock && <g transform={`translate(${place([dock.x, dock.y]).join(' ')}) rotate(${angle + 90 - dock.angle})`} className="dock-marker"><rect x="-13" y="-5" width="26" height="13" rx="4"/><path d="M-4 3H4"/></g>}
            {robot && <g transform={`translate(${place([robot.x, robot.y]).join(' ')}) rotate(${angle + 90 - robot.angle})`} className="robot-marker"><circle r="11"/><circle r="7"/><path d="M0 -8L-2.5 -4H2.5Z"/></g>}
          </g>
        </svg>
        <div className="map-tools" aria-label={t('floorControls')} dir="ltr">
          <div>{tool('zoomIn', Plus, () => zoomAt(zoom * 1.24, [size[0] / 2, size[1] / 2]))}
            {tool('zoomOut', Minus, () => zoomAt(zoom / 1.24, [size[0] / 2, size[1] / 2]))}</div>
          <div>{tool('rotateRight', RotateCw, () => rotate(90))}
            {tool('rotateLeft', RotateCcw, () => rotate(-90))}</div>
          <div>{tool('reset', LocateFixed, reset)}</div>
        </div>
      </>}
    </div>
    {!props.readOnly && <div className="map-footer">
      <div className="map-footer-info">
        {props.updated && <span>{t('lastUpdate')} · <time dir="ltr">{props.updated}</time></span>}
        {!editTool && map && scope === 'zone' && !props.zone && <span>{t('draw')}</span>}
        {!editTool && scope === 'zone' && props.zone && <button className="text-button" onClick={() => props.setZone(undefined)}>{t('clear')}</button>}
        {!editTool && scope === 'rooms' && props.rooms.length > 0 && <b>{props.rooms.length} {t('selected')}</b>}
      </div>
      <div className="map-footer-actions">
        {props.connect}
        {!editTool && props.maps.length > 1 && <label className="floor-picker"><Layers size={15}/>
          <select aria-label={t('floor')} value={props.mapId} onChange={event => props.setMapId(event.target.value)}>
            {props.maps.map(({ id, name }) => <option key={id} value={id}>{props.demo && mapNames[id] ? t(mapNames[id]) : name}</option>)}
          </select><ChevronDown size={14}/></label>}
        {!editTool && props.canEdit && <button type="button" className="secondary-button edit-map-button" onClick={() => selectEdit('renameRoom')}>
          <PencilLine size={15}/>{t('editMap')}</button>}
      </div>
    </div>}
    {confirm && <Modal title={t('confirmEdit')} closeLabel={t('close')} close={() => { if (!saving) setConfirm(undefined); }}>
      <div className="edit-confirm">
        <p>{t(props.demo ? 'demoEditCopy' : 'liveEditCopy')}</p>
        <strong>{confirm.kind === 'renameRoom' ? confirm.name : t(confirm.kind)}</strong>
        <div className="edit-confirm-actions">
          <button type="button" className="primary-button" disabled={saving || !props.canSave} onClick={() => void confirmEdit()}>{t('saveEdit')}</button>
          <button type="button" className="secondary-button" disabled={saving} onClick={() => setConfirm(undefined)}>{t('cancelEdit')}</button>
        </div>
      </div>
    </Modal>}
  </section>;
}
