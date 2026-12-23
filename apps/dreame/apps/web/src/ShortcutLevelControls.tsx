import { Droplets, RotateCcw, Wind } from 'lucide-react';
import type { Level, SavedLivingKitchen, VacuumRoute, Water } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { RouteIcon, SuctionIcon, suctionLabel } from './CleaningChoiceIcons';
import {
  moppingRoutes,
  shortcutLevels,
  shortcutStages,
  shortcutStartLevels,
  type ShortcutLevels,
} from './shortcutLevels';

export function ShortcutLevelControls({
  entry,
  levels,
  override,
  disabled,
  extended,
  vacuumRoutes,
  wetnessAvailable,
  waterLevels,
  change,
  reset,
  t,
}: {
  entry: SavedLivingKitchen;
  levels: readonly Level[];
  override?: ShortcutLevels;
  disabled: boolean;
  extended: boolean;
  vacuumRoutes: readonly VacuumRoute[];
  wetnessAvailable: boolean;
  waterLevels: readonly Water[];
  change: (patch: ShortcutLevels) => void;
  reset: () => void;
  t: (key: TextKey) => string;
}) {
  const stages = shortcutStages(entry);
  const selected = shortcutLevels(entry, override);
  const changed = Object.keys(shortcutStartLevels(entry, override)).length > 0;
  return (
    <div className="plan-level-controls">
      {stages.sweep && (
        <div className="plan-level-stage">
          <div className="plan-stage-line">
            <Wind size={17} aria-hidden="true" />
            <span>{t('sweep')}</span>
            {entry.sweepPasses &&
              (extended ? (
                <div className="plan-segment" role="group" aria-label={`${entry.name} · ${t('planSweepPasses')}`}>
                  {([1, 2] as const).map(n => (
                    <button
                      type="button"
                      key={n}
                      disabled={disabled}
                      aria-pressed={selected.sweepPasses === n}
                      onClick={() => change({ sweepPasses: n })}
                    >
                      ×{n}
                    </button>
                  ))}
                </div>
              ) : (
                <b>×{entry.sweepPasses}</b>
              ))}
          </div>
          <div
            className="suction-choices plan-icon-choices"
            role="group"
            aria-label={`${entry.name} · ${t('suction')}`}
          >
            {levels.map(level => {
              const label = t(suctionLabel(level, levels));
              return (
                <button
                  type="button"
                  key={level}
                  disabled={disabled}
                  aria-pressed={selected.suction === level}
                  aria-label={label}
                  title={label}
                  onClick={() => change({ suction: level })}
                >
                  <span>
                    <SuctionIcon value={level} size={16} />
                  </span>
                  <span className="plan-choice-caption">{label}</span>
                </button>
              );
            })}
          </div>
          {(vacuumRoutes.length > 0 || selected.sweepRoute !== undefined) && (
            <div className="plan-level-stage">
              <small>{t('sweepRoute')}</small>
              <div
                className="route-choices plan-icon-choices"
                role="group"
                aria-label={`${entry.name} · ${t('sweepRoute')}`}
              >
                {Array.from(new Set([...vacuumRoutes, ...(selected.sweepRoute ? [selected.sweepRoute] : [])])).map(
                  route => (
                    <button
                      type="button"
                      key={route}
                      disabled={disabled || !vacuumRoutes.includes(route)}
                      aria-pressed={selected.sweepRoute === route}
                      aria-label={t(route)}
                      title={t(route)}
                      onClick={() => change({ sweepRoute: route })}
                    >
                      <RouteIcon value={route} size={25} />
                      <span className="plan-choice-caption">{t(route)}</span>
                    </button>
                  ),
                )}
              </div>
              {selected.sweepRoute === undefined && <small>{t('planCurrentRoute')}</small>}
              {selected.sweepRoute !== undefined && !vacuumRoutes.includes(selected.sweepRoute) && (
                <small role="status">{t('sweepRouteUnavailable')}</small>
              )}
            </div>
          )}
          {(!selected.suction || !levels.includes(selected.suction)) && (
            <small>{selected.suction ? t(suctionLabel(selected.suction, levels)) : t('planDeviceLevel')}</small>
          )}
        </div>
      )}
      {stages.mop && (
        <div className="plan-level-stage">
          <div className="plan-stage-line">
            <Droplets size={17} aria-hidden="true" />
            <span>
              {t('mop')}
              {selected.water ? ` · ${t(selected.water)}` : selected.wetness ? ` · ${selected.wetness}/32` : ''}
            </span>
          </div>
          <div
            className="route-choices plan-icon-choices"
            role="group"
            aria-label={`${entry.name} · ${t('planMopRoute')}`}
          >
            {moppingRoutes.map(route => (
              <button
                type="button"
                key={route}
                disabled={disabled}
                aria-pressed={selected.route === route}
                aria-label={t(route)}
                title={t(route)}
                onClick={() => change({ route })}
              >
                <RouteIcon value={route} size={25} />
                <span className="plan-choice-caption">{t(route)}</span>
              </button>
            ))}
          </div>
          {extended && (wetnessAvailable || waterLevels.length > 0) && (
            <label className="plan-moisture-choice">
              <span>{t(wetnessAvailable ? 'wetness' : 'water')}</span>
              {wetnessAvailable ? (
                <select
                  aria-label={`${entry.name} · ${t('wetness')}`}
                  disabled={disabled}
                  value={selected.wetness ?? ''}
                  onChange={e => {
                    const value = e.target.value;
                    change({ wetness: value ? Number(value) : undefined, water: undefined });
                  }}
                >
                  <option value="">{t('planSavedMoisture')}</option>
                  {Array.from({ length: 32 }, (_, i) => i + 1).map(n => (
                    <option key={n} value={n}>
                      {n}/32
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  aria-label={`${entry.name} · ${t('water')}`}
                  disabled={disabled}
                  value={selected.water ?? ''}
                  onChange={e =>
                    change({ water: (e.target.value || undefined) as Water | undefined, wetness: undefined })
                  }
                >
                  <option value="">{t('planSavedMoisture')}</option>
                  {Array.from(new Set([...waterLevels, ...(selected.water ? [selected.water] : [])])).map(value => (
                    <option key={value} value={value}>
                      {t(value)}
                    </option>
                  ))}
                </select>
              )}
            </label>
          )}
        </div>
      )}
      {changed && (
        <div className="plan-level-override">
          <small>{t('planNextRunLevels')}</small>
          <button type="button" className="secondary-button" disabled={disabled} onClick={reset}>
            <RotateCcw size={13} aria-hidden="true" />
            {t('planResetLevels')}
          </button>
        </div>
      )}
    </div>
  );
}
