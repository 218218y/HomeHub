import { Droplet, Wind } from 'lucide-react';
import type { TextKey } from '../../../packages/i18n';
import { Hint } from '../../../../../shared/ui/react/Hint';
import type { PassCount } from './cleaningPassPlan';

type Translator = (key: TextKey) => string;
const next = (value: PassCount): PassCount => (value === 3 ? 1 : value === 1 ? 2 : 3);

// Each count cycles ×1 → ×2 → ×3 like the ordinary passes button. Start sends the
// selected counts as they are; there is nothing to save first.
export function IndependentPasses({
  sweep,
  mop,
  setSweep,
  setMop,
  editable,
  status,
  t,
}: {
  sweep: PassCount;
  mop: PassCount;
  setSweep: (value: PassCount) => void;
  setMop: (value: PassCount) => void;
  editable: boolean;
  status?: TextKey;
  t: Translator;
}) {
  return (
    <div className="independent-passes">
      <div className="independent-counts">
        {(
          [
            { label: 'planSweepPasses', short: 'independentSweepShort', value: sweep, change: setSweep, Icon: Wind },
            { label: 'planMopPasses', short: 'independentMopShort', value: mop, change: setMop, Icon: Droplet },
          ] as const
        ).map(({ label, short, value, change, Icon }) => (
          <Hint key={label} text={t('independentCountHint')}>
            {described => (
              <button
                type="button"
                {...described}
                className="secondary-button passes-button independent-count"
                disabled={!editable}
                aria-label={`${t(label)} · ×${value}`}
                onClick={() => change(next(value))}
              >
                <Icon size={16} aria-hidden="true" />
                <span aria-hidden="true">{t(short)}</span>
                <b aria-hidden="true" dir="ltr">
                  ×{value}
                </b>
              </button>
            )}
          </Hint>
        ))}
      </div>
      {status && (
        <p className="info-copy" role="status">
          {t(status)}
        </p>
      )}
    </div>
  );
}
