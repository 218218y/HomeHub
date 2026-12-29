import {
  LocateFixed,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import type { TextKey } from '../../../../packages/i18n';
import { normalize } from '../../../../packages/map-renderer/transform';
import type { SavedView } from './useSavedView';

type T = (key: TextKey) => string;

/** Which way is up. A press returns the map to its own angle. */
export function Orientation({ angle, reset, t }: { angle: number; reset: () => void; t: T }) {
  return (
    <button
      type="button"
      className="orientation"
      dir="ltr"
      title={t('resetAngle')}
      aria-label={`${t('resetAngle')} · ${angle}°`}
      onClick={reset}
    >
      <span aria-hidden="true">↑</span>
      <b>{angle}°</b>
    </button>
  );
}

type Props = {
  saved: SavedView;
  /** Zooms around the middle of the map. */
  zoomTo: (zoom: number) => void;
  fullscreen?: { on: boolean; toggle: () => void };
  t: T;
};

export function MapTools({ saved, zoomTo, fullscreen, t }: Props) {
  const { view, update } = saved;
  const rotate = (amount: number) => update({ ...view, rotation: normalize(view.rotation + amount), offset: [0, 0] });
  const tool = (key: TextKey, Icon: LucideIcon, onClick: () => void) => (
    <button type="button" className="icon-button" title={t(key)} aria-label={t(key)} onClick={onClick}>
      <Icon size={17} />
    </button>
  );
  return (
    <div className="map-tools" aria-label={t('floorControls')} dir="ltr">
      <div>
        {tool('zoomIn', Plus, () => zoomTo(view.zoom * 1.24))}
        {tool('zoomOut', Minus, () => zoomTo(view.zoom / 1.24))}
      </div>
      <div>
        {tool('rotateRight', RotateCw, () => rotate(90))}
        {tool('rotateLeft', RotateCcw, () => rotate(-90))}
      </div>
      <div>
        {tool('resetZoom', LocateFixed, () => update({ ...view, zoom: 1, offset: [0, 0] }))}
        {tool('reset', Undo2, saved.reset)}
      </div>
      {fullscreen && (
        <div>
          {tool(
            fullscreen.on ? 'exitFullscreen' : 'fullscreen',
            fullscreen.on ? Minimize2 : Maximize2,
            fullscreen.toggle,
          )}
        </div>
      )}
    </div>
  );
}

/** Another browser of the home saved a newer view of this map. */
export function NewerViewNotice({ saved, t }: { saved: SavedView; t: T }) {
  const { newer, update, dismissNewer } = saved;
  if (!newer) return null;
  return (
    <div className="map-view-notice">
      <span role="status">{t(newer.conflict ? 'viewConflict' : 'viewNewer')}</span>
      <button
        type="button"
        className="text-button"
        onClick={() => {
          update(newer.value, false);
          dismissNewer();
        }}
      >
        {t('applyNewerView')}
      </button>
      {newer.conflict && (
        <button type="button" className="text-button" onClick={() => update(saved.view)}>
          {t('saveCurrentView')}
        </button>
      )}
    </div>
  );
}

/** The state of saving the view, with a way to try again. */
export function ViewSaving({ saved, t }: { saved: SavedView; t: T }) {
  const { failure, view, update } = saved;
  return (
    <>
      {saved.saving && <span role="status">{t('viewSaving')}</span>}
      {failure && (
        <button
          type="button"
          className="text-button"
          title={
            failure.status === undefined
              ? t('mapPreferenceUnconfirmed')
              : `${t('mapPreferenceRejected')} (HTTP ${failure.status})`
          }
          onClick={() => update(view, true, true)}
        >
          {t('retryMapPreference')}
          {failure.status !== undefined && <bdi> (HTTP {failure.status})</bdi>}
        </button>
      )}
    </>
  );
}

/** Stands in the corner also when there is no map to show, and above the notices of the page. */
export function MapRefresh({ run, busy, t }: { run: () => void; busy: boolean; t: (key: TextKey) => string }) {
  const label = t('refreshRobotMap');
  return (
    <button
      type="button"
      className="map-refresh"
      title={label}
      aria-label={label}
      aria-busy={busy}
      disabled={busy}
      onClick={run}
    >
      <RefreshCw size={16} />
    </button>
  );
}
