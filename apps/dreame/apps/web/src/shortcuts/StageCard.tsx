import { useId, type ReactNode } from 'react';
import { Droplets, Repeat2, Wind } from 'lucide-react';
import type { Bounds, MapData, NativeShortcutTask } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { RouteIcon, SuctionIcon } from '../CleaningChoiceIcons';
import { localizedRoom } from '../map/roomNames';
import { ShortcutMapPreview } from '../ShortcutMapPreview';

export function roomName(map: MapData | undefined, id: number, t: (key: TextKey) => string) {
  if (id === -1) return t('all');
  const room = map?.rooms.find(item => item.id === id);
  return room ? localizedRoom(room, false, t) : `#${id}`;
}

/** One stage of a saved shortcut: the rooms on the map and what is done in each. */
export function StageCard({
  stage,
  stageIndex,
  map,
  device,
  exclusion,
  t,
}: {
  stage: NativeShortcutTask[];
  stageIndex: number;
  map?: MapData;
  device: string;
  exclusion?: Bounds;
  t: (key: TextKey) => string;
}) {
  const headingId = useId();
  const roomIds = stage.map(task => task.roomId);
  const stageModes = [...new Set(stage.map(task => task.mode))].map(mode => t(mode));
  return (
    <article className="native-plan-stage-card" aria-labelledby={headingId}>
      <div className="native-plan-stage-card-header">
        <div>
          <h4 id={headingId}>
            {t('nativeStage')} {stageIndex + 1}
          </h4>
          <small>
            {roomIds[0] === -1 ? t('all') : `${stage.length} · ${t('nativeSelectedRooms')}`}
            {stageModes.length ? ` · ${stageModes.join(' / ')}` : ''}
          </small>
        </div>
        <span className="native-stage-number">{stageIndex + 1}</span>
      </div>
      <div className="native-plan-stage-card-body">
        <ShortcutMapPreview map={map} deviceId={device} rooms={roomIds} exclusion={exclusion} t={t} />
        <div className="native-plan-room-list">
          {stage.map((task, roomIndex) => (
            <RoomPlanCard key={task.roomId} task={task} map={map} order={roomIndex + 1} t={t} />
          ))}
        </div>
      </div>
    </article>
  );
}

function RoomPlanCard({
  task,
  map,
  order,
  t,
}: {
  task: NativeShortcutTask;
  map?: MapData;
  order: number;
  t: (key: TextKey) => string;
}) {
  return (
    <div className="native-plan-room-card">
      <div className="native-plan-room-heading">
        <strong dir="auto">{roomName(map, task.roomId, t)}</strong>
        <span className="native-plan-order">{order}</span>
      </div>
      <div className="native-plan-choices" role="list">
        <PlanChoice label={t(task.mode)} hint={t('mode')}>
          {task.mode !== 'mop' && <Wind size={task.mode === 'sweep' ? 20 : 16} />}
          {task.mode !== 'sweep' && <Droplets size={task.mode === 'mop' ? 20 : 16} />}
        </PlanChoice>
        <PlanChoice label={`×${task.passes}`} hint={t('passes')} ltr>
          <Repeat2 size={20} />
        </PlanChoice>
        {task.mode !== 'mop' && (
          <PlanChoice label={t(task.suction)} hint={t('suction')}>
            <SuctionIcon value={task.suction} size={22} />
          </PlanChoice>
        )}
        {task.wetness != null && (
          <PlanChoice label={`${t('wetness')} ${task.wetness}`} hint={t('wetness')}>
            <Droplets size={20} />
          </PlanChoice>
        )}
        {task.route && (
          <PlanChoice label={t(task.route)} hint={t(task.mode === 'mop' ? 'planMopRoute' : 'sweepRoute')}>
            <RouteIcon value={task.route} size={26} />
          </PlanChoice>
        )}
      </div>
    </div>
  );
}

/** What the saved shortcut will do, drawn like a selected option of the cleaning controls. */
function PlanChoice({
  label,
  hint,
  ltr,
  children,
}: {
  label: string;
  hint: string;
  ltr?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="native-plan-choice" role="listitem" title={hint}>
      <span className="native-plan-choice-icon" aria-hidden="true">
        {children}
      </span>
      <span className="native-plan-choice-label" dir={ltr ? 'ltr' : undefined}>
        {label}
      </span>
    </span>
  );
}
