import type { ScheduleRoomSettings } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import { modes, suction } from './choices';

type RoomOptions = Omit<ScheduleRoomSettings, 'room'>;

/** How a room is cleaned: the mode, the passes, the suction and the wetness. */
export function ScheduleOptions({
  value,
  update,
  t,
  common = false,
}: {
  value: RoomOptions;
  update: (value: Partial<RoomOptions>) => void;
  t: (key: TextKey) => string;
  common?: boolean;
}) {
  return (
    <div className="schedule-fields">
      <label>
        {t('mode')}
        <select value={value.mode} onChange={e => update({ mode: Number(e.target.value) })}>
          {modes.map((mode, index) => (
            <option key={mode} value={index}>
              {t(mode)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('passes')}
        <select value={value.passes} onChange={e => update({ passes: Number(e.target.value) })}>
          {[1, 2, 3].map(n => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      {(common || value.mode !== 1 || !Number.isInteger(value.suction) || value.suction < 0 || value.suction > 3) && (
        <label>
          {t('suction')}
          <select value={value.suction} onChange={e => update({ suction: Number(e.target.value) })}>
            {suction.map((level, index) => (
              <option key={level} value={index}>
                {t(level)}
              </option>
            ))}
          </select>
        </label>
      )}
      {(common || value.mode !== 0 || !Number.isInteger(value.wetness) || value.wetness < 1 || value.wetness > 32) && (
        <label>
          {t('wetness')}
          <input
            type="number"
            min="1"
            max="32"
            required
            value={value.wetness}
            onChange={e => update({ wetness: Number(e.target.value) })}
          />
        </label>
      )}
    </div>
  );
}
