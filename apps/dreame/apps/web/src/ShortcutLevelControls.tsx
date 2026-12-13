import { Droplets, RotateCcw, Wind } from 'lucide-react';
import type { Level, SavedLivingKitchen } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { RouteIcon, SuctionIcon, suctionLabel } from './CleaningChoiceIcons';
import { moppingRoutes, shortcutLevels, shortcutStages, shortcutStartLevels, type ShortcutLevels } from './shortcutLevels';

export function ShortcutLevelControls({ entry, levels, override, disabled, change, reset, t }: {
  entry: SavedLivingKitchen; levels: readonly Level[]; override?: ShortcutLevels; disabled: boolean;
  change: (patch: ShortcutLevels) => void; reset: () => void; t: (key: TextKey) => string;
}) {
  const stages = shortcutStages(entry);
  const selected = shortcutLevels(entry, override);
  const changed = Object.keys(shortcutStartLevels(entry, override)).length > 0;
  return <div className="plan-level-controls">
    {stages.sweep && <div className="plan-level-stage">
      <div className="plan-stage-line"><Wind size={17} aria-hidden="true"/><span>{t('sweep')}</span>{entry.sweepPasses && <b>×{entry.sweepPasses}</b>}</div>
      <div className="suction-choices plan-icon-choices" role="group" aria-label={`${entry.name} · ${t('suction')}`}>
        {levels.map(level => {
          const label = t(suctionLabel(level, levels));
          return <button type="button" key={level} disabled={disabled} aria-pressed={selected.suction === level}
            aria-label={label} title={label} onClick={() => change({suction: level})}>
            <span><SuctionIcon value={level} size={16}/></span><span className="plan-choice-caption">{label}</span>
          </button>;
        })}
      </div>
      {(!selected.suction || !levels.includes(selected.suction)) && <small>{selected.suction ? t(suctionLabel(selected.suction, levels)) : t('planDeviceLevel')}</small>}
    </div>}
    {stages.mop && <div className="plan-level-stage">
      <div className="plan-stage-line"><Droplets size={17} aria-hidden="true"/><span>{t('mop')}{entry.settings?.water ? ` · ${t(entry.settings.water)}` : entry.settings?.wetness ? ` · ${entry.settings.wetness}/32` : ''}</span></div>
      <div className="route-choices plan-icon-choices" role="group" aria-label={`${entry.name} · ${t('planMopRoute')}`}>
        {moppingRoutes.map(route => <button type="button" key={route} disabled={disabled} aria-pressed={selected.route === route}
          aria-label={t(route)} title={t(route)} onClick={() => change({route})}>
          <RouteIcon value={route} size={25}/><span className="plan-choice-caption">{t(route)}</span>
        </button>)}
      </div>
    </div>}
    {changed && <div className="plan-level-override"><small>{t('planNextRunLevels')}</small><button type="button" className="secondary-button" disabled={disabled} onClick={reset}><RotateCcw size={13} aria-hidden="true"/>{t('planResetLevels')}</button></div>}
  </div>;
}
