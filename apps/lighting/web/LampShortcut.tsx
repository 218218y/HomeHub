import { ShortcutCard } from '../../../shared/ui/react/HomeShortcuts.tsx';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { Slider } from './Channels.tsx';
import type { Action, Overview } from './contracts.ts';

/** The card of the lamp on the home page. */
export function LampShortcut({
  data,
  viewOnly,
  unavailable,
  operation,
  apply,
}: {
  data: Overview;
  viewOnly: boolean;
  unavailable: boolean;
  operation: ReturnType<typeof useOperation>;
  apply: (action: Action) => void;
}) {
  const { state } = data;
  const disabled = viewOnly || unavailable;
  return (
    <ShortcutCard
      name={data.name}
      className="lighting-shortcut"
      state={
        viewOnly
          ? 'צפייה בלבד'
          : unavailable && !operation.busy
            ? 'לא זמין / ממתין'
            : operation.busy
              ? 'מבצע…'
              : state.main_power || state.ambient_power
                ? 'דולק'
                : state.main_power === false && state.ambient_power === false
                  ? 'כבוי'
                  : 'מחובר'
      }
      notice={operation.notice}
      icon={
        <span
          className="shortcut-lamp"
          data-on={state.main_power || state.ambient_power ? 'true' : 'false'}
          aria-hidden="true"
        />
      }
    >
      <div className="shortcut-light-channels">
        {typeof state.main_power === 'boolean' && (
          <section className="channel shortcut-light-channel">
            <div className="section-head">
              <h2>תאורה ראשית</h2>
              <button
                disabled={disabled}
                aria-pressed={state.main_power}
                onClick={() => apply({ main_power: !state.main_power })}
              >
                {state.main_power ? 'כיבוי' : 'הדלקה'}
              </button>
            </div>
            {typeof state.main_brightness === 'number' && (
              <Slider
                label="עוצמה ראשית"
                min={1}
                max={100}
                value={state.main_brightness}
                suffix="%"
                disabled={disabled || !state.main_power}
                apply={main_brightness => apply({ main_brightness })}
              />
            )}
          </section>
        )}
        {typeof state.ambient_power === 'boolean' && (
          <section className="channel shortcut-light-channel">
            <div className="section-head">
              <h2>הילה אחורית</h2>
              <button
                disabled={disabled}
                aria-pressed={state.ambient_power}
                onClick={() => apply({ ambient_power: !state.ambient_power })}
              >
                {state.ambient_power ? 'כיבוי' : 'הדלקה'}
              </button>
            </div>
            {typeof state.ambient_brightness === 'number' && (
              <Slider
                label="עוצמת הילה"
                min={1}
                max={100}
                value={state.ambient_brightness}
                suffix="%"
                disabled={disabled || !state.ambient_power}
                apply={ambient_brightness => apply({ ambient_brightness })}
              />
            )}
          </section>
        )}
      </div>
    </ShortcutCard>
  );
}
