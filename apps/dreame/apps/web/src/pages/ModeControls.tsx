import { LayoutGrid, Layers3, Repeat2, Sparkles } from 'lucide-react';
import { Hint } from '../../../../../../shared/ui/react/Hint';
import { IndependentPasses } from '../IndependentPasses';
import { modeIcons } from '../modeIcons';
import { separateStatus } from '../robot/cleaningPlan';
import type { Dashboard } from '../robot/useDashboard';

const geniusOptions = [
  ['routine', 'geniusRoutine', 'geniusRoutineHint', Sparkles],
  ['deep', 'geniusDeep', 'geniusDeepHint', Layers3],
] as const;
const modeHints = {
  sweep: 'sweepModeHint',
  mop: 'mopModeHint',
  both: 'bothModeHint',
  sweepThenMop: 'sweepThenMopModeHint',
} as const;

type Props = { dashboard: Dashboard };

/** Sweeping, mopping or both, with the home's saved defaults and the number of passes. */
export function ModeControls({ dashboard }: Props) {
  const { t, snapshot, robot, draft, plan, work } = dashboard;
  const { scopeLocked, geniusActive } = robot;
  return (
    <div className="control-group">
      <h3>{t('mode')}</h3>
      <SavedDefaults dashboard={dashboard} />
      <div className="segments mode-segments">
        {snapshot.modes.length ? (
          snapshot.modes.map(value => {
            const Icon = modeIcons[value];
            return (
              <Hint key={value} text={t(modeHints[value])}>
                {described => (
                  <button
                    {...described}
                    disabled={plan.levelsDisabled}
                    aria-pressed={!geniusActive && snapshot.mode === value}
                    onClick={() => {
                      if (geniusActive || snapshot.mode !== value)
                        work.requestChange({ kind: 'mode', value, thoroughRoute: true });
                    }}
                  >
                    <Icon size={15} aria-hidden="true" />
                    {t(value)}
                  </button>
                )}
              </Hint>
            );
          })
        ) : (
          <span className="info-copy">{t('unknown')}</span>
        )}
      </div>
      {!scopeLocked && geniusActive && draft.scope !== 'all' && (
        <p className="info-copy" role="status">
          {t('geniusWholeHome')}
        </p>
      )}
      {!scopeLocked && <Passes dashboard={dashboard} />}
    </div>
  );
}

function SavedDefaults({ dashboard }: Props) {
  const { t, snapshot, robotView, robot, draft, flights, plan, command } = dashboard;
  const defaults = dashboard.cleaningDefaults.current?.value;
  if (!defaults) return null;
  const { mode } = defaults;
  const blocked =
    robot.active || flights.pending || plan.levelsDisabled || Boolean(mode && !snapshot.modes.includes(mode));
  async function apply() {
    if (blocked || !defaults) return;
    if (mode && (mode !== snapshot.mode || robot.geniusActive)) {
      const receipt = await command({ kind: 'mode', value: mode, thoroughRoute: true });
      if (receipt?.status !== 'verified' || !robotView.isCurrent()) return;
    }
    draft.applyPasses({
      ...defaults,
      separate: (mode ?? snapshot.mode) === 'sweepThenMop' && defaults.separate,
    });
  }
  return (
    <button type="button" className="secondary-button" disabled={blocked} onClick={() => void apply()}>
      {t('cleaningDefaultsApply')}
    </button>
  );
}

/** One count for rooms and zones, or separate counts for sweeping and mopping. */
function Passes({ dashboard }: Props) {
  const { t, demo, snapshot, robot, draft, maps, plan } = dashboard;
  const { scope, passes, independent } = draft;
  const shared = scope !== 'all' && maps.onActiveMap;
  if (!robot.separatePassesAvailable && !shared) return null;
  return (
    <div className="independent-panel">
      {shared && (
        <div className="pass-toolbar">
          <p className="info-copy room-pass-hint">
            {t(
              independent
                ? 'passesUsingSeparate'
                : scope === 'rooms'
                  ? passes
                    ? 'passesOverrideHint'
                    : 'roomDefaultHint'
                  : 'passes',
            )}
          </p>
          <button
            type="button"
            className="secondary-button passes-button"
            aria-label={`${t('passes')} · ${passes ? '×' + passes : t('roomDefault')}`}
            title={t(passes ? 'passesOverrideHint' : 'roomDefaultHint')}
            disabled={independent || plan.levelsDisabled}
            onClick={draft.cyclePasses}
          >
            {passes ? <Repeat2 size={16} aria-hidden="true" /> : <LayoutGrid size={16} aria-hidden="true" />}
            {passes > 0 && (
              <b aria-hidden="true" dir="ltr">
                ×{passes}
              </b>
            )}
          </button>
        </div>
      )}
      {robot.separatePassesAvailable && (
        <Hint text={t('independentToggleHint')}>
          {described => (
            <button
              type="button"
              {...described}
              className="secondary-button independent-toggle"
              aria-expanded={independent}
              disabled={plan.levelsDisabled || (!robot.inactive && !plan.canYield)}
              onClick={draft.toggleSeparate}
            >
              <Repeat2 size={16} aria-hidden="true" />
              {t(independent ? 'independentExit' : 'independentTitle')}
            </button>
          )}
        </Hint>
      )}
      {independent && (
        <IndependentPasses
          sweep={draft.sweepPasses}
          mop={draft.mopPasses}
          setSweep={draft.setSweepPasses}
          setMop={draft.setMopPasses}
          editable={(robot.inactive || plan.canYield) && !plan.disabled}
          status={separateStatus(plan, robot, draft, snapshot, demo)}
          t={t}
        />
      )}
    </div>
  );
}

/** The robot's own program that chooses the levels by itself, for the whole home only. */
export function GeniusControls({ dashboard }: Props) {
  const { t, snapshot, robot, plan, command, work } = dashboard;
  const genius = snapshot.cleanGenius;
  if (!genius || !(work.displayedScope === 'all' || (robot.scopeLocked && robot.geniusActive))) return null;
  const disabled = plan.settingsDisabled || !robot.inactive;
  return (
    <>
      <div className="control-group genius-controls">
        <h3>{t('cleanGenius')}</h3>
        <div className="segments" role="group" aria-label={t('cleanGenius')}>
          {geniusOptions.map(([value, label, hint, Icon]) => {
            const pressed = genius.level === value;
            return (
              <Hint key={value} text={t(hint)}>
                {described => (
                  <button
                    type="button"
                    {...described}
                    disabled={disabled}
                    aria-pressed={pressed}
                    onClick={() => {
                      if (!pressed) void command({ kind: 'cleanGenius', value });
                    }}
                  >
                    <Icon size={15} aria-hidden="true" />
                    {t(label)}
                  </button>
                )}
              </Hint>
            );
          })}
        </div>
      </div>
      {robot.geniusActive && genius.mode && (
        <label className="setting-line">
          <span>{t('geniusSequence')}</span>
          <span className="small-select">
            <select
              value={genius.mode}
              disabled={disabled}
              onChange={event =>
                void command({ kind: 'cleanGeniusMode', value: event.target.value as 'both' | 'sweepThenMop' })
              }
            >
              <option value="both">{t('both')}</option>
              <option value="sweepThenMop">{t('sweepThenMop')}</option>
            </select>
          </span>
        </label>
      )}
    </>
  );
}
