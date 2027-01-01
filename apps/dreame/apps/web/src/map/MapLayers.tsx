import { useId } from 'react';
import type { Bounds, MapData, MapLive, Point } from '../../../../packages/api-contracts';
import type { MapEditorState } from './useMapEditor';

const still = { pointerEvents: 'none' } as const;

function Rectangle({ bounds: [x0, y0, x1, y1], className }: { bounds: Bounds; className: string }) {
  return <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} className={className} {...still} />;
}
function WallDraft({ points: [x1, y1, x2, y2] }: { points: readonly [number, number, number, number] }) {
  return <line x1={x1} y1={y1} x2={x2} y2={y2} className="wall-draft" {...still} />;
}

/** What the robot already cleaned. Older reports have one path, without the kind of cleaning. */
function CleanedFloor({ map, live }: { map: MapData; live: MapLive }) {
  const floorClip = useId();
  const { coverage } = live;
  if (!coverage?.sweep && !coverage?.mop)
    return live.path ? <path d={live.path} className="clean-path" {...still} /> : null;
  return (
    <g {...still}>
      <defs>
        <clipPath id={floorClip}>
          {map.shapes
            .filter(shape => shape.id > 0)
            .map(shape => (
              <path key={shape.id} d={shape.d} />
            ))}
        </clipPath>
      </defs>
      {coverage.mop && (
        <path
          d={coverage.mop}
          className="mop-coverage"
          clipPath={`url(#${floorClip})`}
          strokeWidth={4 * (map.gridSize ?? 50)}
        />
      )}
      {coverage.sweep && <path d={coverage.sweep} className="clean-path sweep-coverage" />}
    </g>
  );
}

type Props = {
  map: MapData;
  live?: MapLive;
  editor: MapEditorState;
  markAnchor?: Point;
  plan?: { path?: string; exclusion?: Bounds };
  activeZones?: Bounds[];
  zones: Bounds[];
  /** What is being drawn now, or was drawn and waits for approval. */
  drawn?: Bounds;
  planDraft: boolean;
};

/** Everything drawn over the floor in the map's own coordinates, from the bottom up. */
export function MapLayers(props: Props) {
  const { map, live, editor, markAnchor, plan, drawn } = props;
  const { tool, removal } = editor;
  const drawnClass =
    tool === 'noGo'
      ? 'no-go zone-edit-draft'
      : tool === 'noMop'
        ? 'no-mop zone-edit-draft'
        : props.planDraft
          ? 'zone-draft plan-exclusion'
          : 'zone-draft';
  return (
    <>
      {tool === 'floorLayer' &&
        editor.removing &&
        editor.layerItems[editor.removeIndex] &&
        (editor.layerLine ? (
          <WallDraft points={editor.layerItems[editor.removeIndex]!} />
        ) : (
          <Rectangle bounds={editor.layerItems[editor.removeIndex]!} className="zone-draft" />
        ))}
      {removal &&
        (removal.kind === 'wall' ? (
          <WallDraft points={removal.points} />
        ) : (
          <Rectangle bounds={[...removal.points]} className="zone-draft" />
        ))}
      {!tool && live && <CleanedFloor map={map} live={live} />}
      {markAnchor && (
        <circle
          cx={markAnchor[0]}
          cy={markAnchor[1]}
          r={map.gridSize ?? 50}
          fill="#ef4444"
          stroke="white"
          strokeWidth={12}
          {...still}
        />
      )}
      {plan?.path && <path d={plan.path} className="plan-coverage" {...still} />}
      {plan?.exclusion && <Rectangle bounds={plan.exclusion} className="zone-draft plan-exclusion" />}
      {!tool &&
        props.activeZones?.map((bounds, index) => (
          <Rectangle key={index} bounds={bounds} className="zone-draft active-zone" />
        ))}
      {props.zones.map((bounds, index) => (
        <Rectangle key={index} bounds={bounds} className="zone-draft selected-zone" />
      ))}
      {drawn && (editor.drawsLine ? <WallDraft points={drawn} /> : <Rectangle bounds={drawn} className={drawnClass} />)}
    </>
  );
}
