import { useState } from 'react';
import type { Device } from './contracts.ts';

const thresholds = [
  ['off', 'ללא תזכורת'],
  ['10%', 'כשנותרו 10%'],
  ['20%', 'כשנותרו 20%'],
  ['7d', 'שבוע מראש'],
  ['14d', 'שבועיים מראש'],
  ['30d', 'חודש מראש'],
] as const;

export function FilterReminder({ device, online }: { device: Device; online: boolean }) {
  const key = 'homehub.aircare.filter.' + device.id;
  const [choice, setChoice] = useState(() => {
    try {
      const value = localStorage.getItem(key);
      return thresholds.find(([id]) => id === value)?.[0] ?? 'off';
    } catch {
      return 'off' as const;
    }
  });
  const [failed, setFailed] = useState(false);
  const days = choice.endsWith('d');
  const value = device.values[days ? 'filterDays' : 'filterRemaining'];
  const known = online && typeof value === 'number' && value >= 0;
  if (typeof device.values.filterDays !== 'number' && typeof device.values.filterRemaining !== 'number') return null;
  return (
    <div className="filter-reminder">
      <label>
        תזכורת להחלפת מסנן
        <select
          value={choice}
          onChange={event => {
            const selected = thresholds.find(([id]) => id === event.currentTarget.value);
            if (!selected) return;
            setChoice(selected[0]);
            try {
              localStorage.setItem(key, selected[0]);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        >
          {thresholds.map(([id, label]) => (
            <option
              key={id}
              value={id}
              disabled={
                id !== 'off' && typeof device.values[id.endsWith('d') ? 'filterDays' : 'filterRemaining'] !== 'number'
              }
            >
              {label}
            </option>
          ))}
        </select>
      </label>
      {failed && <small role="status">הבחירה תקפה עד לרענון הדף בלבד</small>}
      {choice !== 'off' && (
        <small role="status">
          {!known
            ? 'ממתין לקריאה מהמטהר'
            : value <= parseInt(choice, 10)
              ? 'הגיע הזמן להכין מסנן חלופי'
              : 'התזכורת תוצג כאן בדפדפן הזה'}
        </small>
      )}
    </div>
  );
}
