import { Armchair, Bath, BedDouble, DoorOpen, Laptop, Soup, Utensils } from 'lucide-react';
import type { Bounds, MapData, Point, Pose } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { ChosenRoom } from './ChosenRoom';
import { localizedRoom } from './roomNames';
import { useGlide } from './useGlide';

const roomIcons = [Armchair, Soup, Utensils, BedDouble, Laptop, DoorOpen, Bath];

type Props = {
  map: MapData;
  demo: boolean;
  /** Names without icons fit a small map. */
  wide: boolean;
  angle: number;
  place: (point: Point) => Point;
  zones: Bounds[];
  /** Rooms in the order in which they were chosen; none while the map is edited. */
  chosen: number[];
  /** While cleaning, the rooms that are not part of the job are dimmed. */
  focused?: number[];
  dock?: Pose | null;
  dockLive: boolean;
  target?: Point;
  robot?: Pose;
  t: (key: TextKey) => string;
};

/** Names and markers, which stay upright and the same size at every angle and zoom. */
export function MapMarks(props: Props) {
  const { map, angle, place, zones, dock, target, robot, t } = props;
  const at = (point: Point) => `translate(${place(point).join(' ')})`;
  const posed = (pose: Pose) => `${at([pose.x, pose.y])} rotate(${angle + 90 - pose.angle})`;
  return (
    <g pointerEvents="none">
      {zones.map((bounds, index) => (
        <g
          key={index}
          className="zone-number"
          transform={at([(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2])}
        >
          <circle r="10" />
          <text textAnchor="middle" y="4">
            {index + 1}
          </text>
        </g>
      ))}
      {map.rooms.map(room => (
        <RoomLabel key={room.id} room={room} transform={at(room.center)} {...props} />
      ))}
      {dock && (
        <g transform={posed(dock)} data-source={props.dockLive ? 'live' : 'saved'} className="dock-marker">
          <title>{t(props.dockLive ? 'dockPositionLive' : 'dockPositionSaved')}</title>
          <rect x="-13" y="-5" width="26" height="13" rx="4" />
          <path d="M-4 3H4" />
        </g>
      )}
      {target && (
        <g className="drive-target-marker" transform={at(target)}>
          <circle r="11" />
          <path d="M-16 0H-7M7 0H16M0 -16V-7M0 7V16" />
          <circle r="3" />
        </g>
      )}
      {robot && <RobotMarker robot={robot} scope={map.id} posed={posed} />}
    </g>
  );
}

function RobotMarker(props: { robot: Pose; scope: string; posed: (pose: Pose) => string }) {
  return (
    <g transform={props.posed(useGlide(props.robot, props.scope))} className="robot-marker">
      <circle r="11" />
      <circle r="7" />
      <path d="M0 -8L-2.5 -4H2.5Z" />
    </g>
  );
}

function RoomLabel(
  props: Pick<Props, 'map' | 'demo' | 'wide' | 'chosen' | 'focused' | 't'> & {
    room: MapData['rooms'][number];
    transform: string;
  },
) {
  const { room, wide, focused } = props;
  const Icon = roomIcons[(room.id - 1) % roomIcons.length] ?? DoorOpen;
  const label = localizedRoom(room, props.demo, props.t);
  return (
    <g
      transform={props.transform}
      className="room-label"
      data-muted={(focused && !focused.includes(room.id)) || undefined}
    >
      {wide && <Icon x={-8} y={-23} size={16} />}
      <text
        className="room-name"
        textAnchor="middle"
        direction={/^[^\p{L}]*[\u0590-\u08FF]/u.test(label) ? 'rtl' : 'ltr'}
        unicodeBidi="plaintext"
        y={wide ? 9 : 4}
      >
        {label}
      </text>
      <ChosenRoom map={props.map} chosen={props.chosen} id={room.id} y={24} />
    </g>
  );
}
