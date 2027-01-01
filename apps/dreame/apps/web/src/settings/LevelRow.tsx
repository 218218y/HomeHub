import { Hint } from '../../../../../../shared/ui/react/Hint';
import { settingHelp } from './settingHelp';
import { ChevronDown, type LucideIcon } from 'lucide-react';
import type { DeviceSetting } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import type { RowProps } from './types';

/** A setting with a few named values. Choosing one sends it at once. */
export function LevelRow<T extends string | number>({
  id,
  icon: Icon,
  label,
  hint,
  current,
  options,
  optionLabel,
  optionDisabled,
  change,
  disabled,
  t,
  save,
}: RowProps & {
  id: string;
  icon: LucideIcon;
  label: TextKey;
  hint: TextKey;
  current: T;
  options: readonly T[];
  optionLabel: (value: T) => string;
  optionDisabled?: (value: T) => boolean;
  change: (value: T) => DeviceSetting;
}) {
  return (
    <Hint as="div" text={t(settingHelp(label, hint))}>
      {description => (
        <div className="robot-setting-row">
          <span className="small-icon">
            <Icon size={17} />
          </span>
          <label htmlFor={id}>
            <strong>{t(label)}</strong>
            <small>{t(hint)}</small>
          </label>
          <span className="small-select">
            <select
              {...description}
              id={id}
              aria-label={t(label)}
              value={current}
              disabled={disabled}
              onChange={event => {
                const value = options.find(option => String(option) === event.target.value);
                if (value !== undefined && value !== current && !optionDisabled?.(value)) void save(change(value));
              }}
            >
              {options.map(value => (
                <option key={value} value={value} disabled={optionDisabled?.(value)}>
                  {optionLabel(value)}
                </option>
              ))}
            </select>
            <ChevronDown size={12} />
          </span>
        </div>
      )}
    </Hint>
  );
}
