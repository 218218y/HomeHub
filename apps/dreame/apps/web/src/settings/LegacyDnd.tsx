import { Hint } from '../../../../../../shared/ui/react/Hint';
import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { isClockTime, type DndSchedule } from '../../../../packages/api-contracts';
import type { RowProps } from './types';

/** Quiet hours of a robot that takes the start, the end and the switch one at a time. */
export function LegacyDnd({ current, disabled, t, save }: { current: DndSchedule } & RowProps) {
  const [start, setStart] = useState(current.start);
  const [end, setEnd] = useState(current.end);
  useEffect(() => setStart(current.start), [current.start]);
  useEffect(() => setEnd(current.end), [current.end]);
  const validStart = isClockTime(start) && (!current.enabled || start !== current.end);
  const validEnd = isClockTime(end) && (!current.enabled || end !== current.start);
  return (
    <Hint as="div" text={t('dndLegacyHint')}>
      {description => (
        <div className="robot-setting-row charging-row">
          <span className="small-icon">
            <Clock size={17} />
          </span>
          <div>
            <strong>{t('dndSchedule')}</strong>
            <small>{t('dndLegacyHint')}</small>
          </div>
          <button
            {...description}
            type="button"
            role="switch"
            className="settings-switch"
            aria-label={t('dndEnabled')}
            aria-checked={current.enabled}
            disabled={disabled || (!current.enabled && current.start === current.end)}
            onClick={() => void save({ kind: 'dndEnabled', value: !current.enabled })}
          >
            <span />
          </button>
          <div className="charging-controls legacy-dnd-controls">
            <label>
              {t('dndStart')}
              <input
                type="time"
                dir="ltr"
                value={start}
                disabled={disabled}
                onChange={event => setStart(event.target.value)}
              />
            </label>
            <label>
              {t('dndEnd')}
              <input
                type="time"
                dir="ltr"
                value={end}
                disabled={disabled}
                onChange={event => setEnd(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="secondary-button"
              disabled={disabled || !validStart || start === current.start}
              onClick={() => {
                if (validStart && start !== current.start) void save({ kind: 'dndStart', value: start });
              }}
            >
              {t('saveDndStart')}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={disabled || !validEnd || end === current.end}
              onClick={() => {
                if (validEnd && end !== current.end) void save({ kind: 'dndEnd', value: end });
              }}
            >
              {t('saveDndEnd')}
            </button>
            {(start !== current.start || end !== current.end) && <small>{t('chargingUnsaved')}</small>}
            {(!validStart || !validEnd) && <small role="status">{t('chargingInvalid')}</small>}
            {current.enabled && current.start > current.end && <small>{t('dndOvernight')}</small>}
          </div>
        </div>
      )}
    </Hint>
  );
}
