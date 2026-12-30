import { useState } from 'react';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { labels, type ActionEvent, type Device } from './contracts.ts';
import { DeviceCard } from './DeviceCard.tsx';
import { heading } from './format.ts';
import { wattsText } from './words.ts';
import { Icon } from './icons.tsx';

export const filters = { all: 'הכול', on: 'פעילים', favorite: 'מועדפים' };
export type Filter = keyof typeof filters;
/** Up to this number every device is in sight, and there is nothing to look for. */
const few = 4;

type CardActions = {
  power: (device: Device, on: boolean, minutes?: number) => void;
  refresh: (id: string) => void;
  favorite: (device: Device) => void;
  open: (kind: 'timer' | 'auto' | 'energy' | 'schedules' | 'settings' | 'log', id: string) => void;
};

/** The first screen: what works now in the house, and a card for each device. */
export function Devices({
  devices,
  alerts,
  connected,
  waiting,
  busy,
  viewOnly,
  asked,
  filter,
  setFilter,
  actions,
}: {
  devices: Device[];
  alerts: ActionEvent[];
  connected: boolean;
  /** What to say in place of the devices, as long as there are none. */
  waiting: string;
  busy: boolean;
  viewOnly: boolean;
  asked: { id: string; on: boolean } | undefined;
  filter: Filter;
  setFilter: (filter: Filter) => void;
  actions: CardActions;
}) {
  const [query, setQuery] = useState('');
  const many = devices.length > few;
  const term = query.trim().toLocaleLowerCase('he-IL');
  const shown = !many
    ? devices
    : devices.filter(
        device =>
          [device.alias, device.name, device.room].some(item => item.toLocaleLowerCase('he-IL').includes(term)) &&
          (filter === 'all' ||
            (filter === 'on' && connected && device.online && device.state === 'on') ||
            (filter === 'favorite' && device.favorite)),
      );
  return (
    <section className="screen">
      {devices.length > 0 && <Now devices={devices} connected={connected} />}
      {many && (
        <div className="tools">
          <label className="search">
            <Icon name="search" />
            <input
              value={query}
              onChange={event => setQuery(event.target.value)}
              type="search"
              aria-label="חיפוש מכשיר או חדר"
              placeholder="חיפוש מכשיר או חדר"
            />
          </label>
          <div className="choice" role="group" aria-label="סינון מכשירים">
            {(Object.keys(filters) as Filter[]).map(id => (
              <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                {filters[id]}
              </button>
            ))}
          </div>
        </div>
      )}
      <ul className="devices">
        {shown.map(device => (
          <li key={device.id}>
            <DeviceCard
              device={device}
              connected={connected}
              busy={busy}
              viewOnly={viewOnly}
              alert={alerts.some(event => event.device_id === device.id)}
              asked={asked?.id === device.id ? asked.on : undefined}
              power={(on, minutes) => actions.power(device, on, minutes)}
              refresh={() => actions.refresh(device.id)}
              favorite={() => actions.favorite(device)}
              open={kind => actions.open(kind, device.id)}
            />
          </li>
        ))}
      </ul>
      {!shown.length && <p className="empty">{devices.length ? 'אין מכשירים בתצוגה זו.' : waiting}</p>}
    </section>
  );
}

/** One line for the whole house: how many devices work, what they draw together and what happens next. */
function Now({ devices, connected }: { devices: Device[]; connected: boolean }) {
  const online = connected ? devices.filter(device => device.online) : [];
  const working = online.filter(device => device.state === 'on');
  const measured = working.filter(device => device.watts !== null);
  const next = online
    .flatMap(device => {
      const summary = device.schedule_summary;
      return summary?.next && !summary.stale ? [{ ...summary.next, device }] : [];
    })
    .sort((a, b) => a.at - b.at)[0];
  const missing = connected ? devices.length - online.length : 0;
  return (
    <section className="now" aria-label="עכשיו בבית" data-on={working.length > 0}>
      <span className="now-sign">
        <Icon name="energy" />
      </span>
      <div className="now-power">
        <strong>
          {!connected ? (
            '—'
          ) : measured.length ? (
            <bdi>{wattsText(measured.reduce((sum, device) => sum + (device.watts ?? 0), 0))}</bdi>
          ) : working.length ? (
            'פועל'
          ) : (
            'הכול כבוי'
          )}
        </strong>
        <span>
          {!connected
            ? 'אין מידע עדכני'
            : devices.length === 1
              ? 'מכשיר אחד'
              : working.length
                ? `${working.length} מתוך ${devices.length} פעילים`
                : devices.length + ' מכשירים'}
        </span>
      </div>
      {next && (
        <p>
          <Icon name="schedules" />
          <span>
            הבא: {labels[next.action]} · <bdi>{heading(next.device)}</bdi> · {nearTime(next.at * 1000)}
          </span>
        </p>
      )}
      {missing > 0 && (
        <p className="now-missing">
          <Icon name="warning" />
          {missing === 1 ? 'מכשיר אחד לא זמין' : missing + ' מכשירים לא זמינים'}
        </p>
      )}
    </section>
  );
}
