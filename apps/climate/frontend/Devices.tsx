import { useLayoutEffect, useRef, useState } from 'react';
import { CirclePower, LayoutGrid, List, Power, Radar, Search, Snowflake } from 'lucide-react';
import { clock, type Action, type Display, type Overview } from './api';
import { viewOnlyPage } from '../../../shared/ui/react/device-client';
import { bindPointerReorder } from '../../../shared/ui/pointer-reorder.js';
import { DeviceCard } from './DeviceCard';

const filters = { all: 'הכול', on: 'פועלים', off: 'כבויים', favorite: 'מועדפים' } as const;
const filterKey = 'homehub-climate-device-filter';

type Filter = keyof typeof filters;

function initialFilter(): Filter {
  try {
    const value = localStorage.getItem(filterKey);
    if (value && Object.hasOwn(filters, value)) return value as Filter;
  } catch {
    /* Browser storage may be disabled. */
  }
  return 'all';
}

function climatePreview(card: HTMLElement) {
  const bounds = card.getBoundingClientRect();
  const preview = card.cloneNode(true) as HTMLElement;
  preview.classList.add('device-drag-preview');
  preview.inert = true;
  preview.setAttribute('aria-hidden', 'true');
  preview.style.width = `${bounds.width}px`;
  preview.style.height = `${bounds.height}px`;
  document.body.append(preview);
  return { preview, bounds };
}

/** The filter and the search text, which stay as they were while another page is shown. */
export function useDeviceSearch() {
  const [filter, setFilter] = useState<Filter>(initialFilter);
  const [query, setQuery] = useState('');
  function selectFilter(value: Filter) {
    setFilter(value);
    try {
      localStorage.setItem(filterKey, value);
    } catch {
      /* Filtering works without storage. */
    }
  }
  return { filter, selectFilter, query, setQuery };
}

/** The page of the air conditioners: search, order, cards and the actions on all of them. */
export function Devices({
  data,
  connected,
  pending,
  scanning,
  search: { filter, selectFilter, query, setQuery },
  command,
  mutate,
  changeDisplay,
  scan,
  powerAll,
  open,
  showSchedules,
  openTimer,
  addByAddress,
}: {
  data: Overview;
  connected: boolean;
  pending: string[];
  scanning: boolean;
  search: ReturnType<typeof useDeviceSearch>;
  command: (id: string, action: Action) => Promise<void>;
  mutate: (path: string, method: string, body?: unknown) => Promise<unknown>;
  changeDisplay: (patch: Partial<Display>) => void;
  scan: () => Promise<void>;
  powerAll: (power: number) => void;
  open: (id: string) => void;
  showSchedules: (id: string) => void;
  openTimer: (id: string) => void;
  addByAddress: () => void;
}) {
  const [proposedOrder, setProposedOrder] = useState<string[]>();
  const deviceGrid = useRef<HTMLDivElement>(null);
  const saveOrder = useRef<(ids: string[]) => void>(() => {});
  const order = [...new Set([...data.display.order, ...data.devices.map(d => d.id)])];
  const sorted = [...data.devices].sort((a, b) => {
    const base = order.indexOf(a.id) - order.indexOf(b.id);
    if (data.display.sort === 'area') return (a.area || 'ת').localeCompare(b.area || 'ת', 'he') || base;
    if (data.display.sort === 'favorite') return Number(b.favorite) - Number(a.favorite) || base;
    return base;
  });
  const visible = sorted.filter(
    d =>
      (filter === 'all' ||
        (filter === 'on' && d.online && d.state.power === 1) ||
        (filter === 'off' && d.online && d.state.power === 0) ||
        (filter === 'favorite' && d.favorite)) &&
      `${d.name} ${d.area}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim()),
  );
  const visibleKey = visible
    .map(d => d.id)
    .sort()
    .join(',');
  useLayoutEffect(() => {
    saveOrder.current = ids => {
      const positions = new Set(visible.map(d => d.id));
      if (ids.length !== positions.size || ids.some(id => !positions.has(id))) return;
      let next = 0;
      const reordered = sorted.map(d => (positions.has(d.id) ? (ids[next++] ?? d.id) : d.id));
      // Keep the slots of devices absent from a partial overview.
      const present = new Set(reordered);
      const missing = new Set(order.filter(id => !present.has(id)).slice(0, Math.max(0, 200 - present.size)));
      let slot = 0;
      const saved = order
        .filter(id => present.has(id) || missing.has(id))
        .map(id => (missing.has(id) ? id : reordered[slot++]!));
      changeDisplay({ sort: 'manual', order: saved });
    };
  });
  useLayoutEffect(() => {
    const grid = deviceGrid.current;
    if (!grid || !connected) return;
    const reorder = bindPointerReorder(grid, {
      cardSelector: '.device-card',
      enabled: () => grid.children.length > 1,
      floatingPreview: climatePreview,
      previewOrder: setProposedOrder,
      commit(ids) {
        setProposedOrder(undefined);
        saveOrder.current(ids);
      },
      restore: () => setProposedOrder(undefined),
    });
    return () => reorder.dispose();
  }, [connected, visibleKey, data.display.layout, data.display.size]);
  const visibleById = new Map(visible.map(device => [device.id, device]));
  const orderedCards =
    proposedOrder?.length === visible.length && proposedOrder.every(id => visibleById.has(id))
      ? proposedOrder.map(id => visibleById.get(id)!)
      : visible;

  return (
    <section className="device-section" aria-label="מזגנים">
      <fieldset className="toolbar device-toolbar" disabled={data.devices.length === 0}>
        <legend className="visually-hidden">סינון ותצוגת מזגנים</legend>
        <div className="segmented device-filters">
          {(Object.keys(filters) as Filter[]).map(key => (
            <button key={key} aria-pressed={filter === key} onClick={() => selectFilter(key)}>
              {filters[key]}
            </button>
          ))}
        </div>
        <Summary data={data} connected={connected} />
        <div className="device-view-tools">
          <label className="search">
            <Search size={17} />
            <input
              aria-label="חיפוש מזגן"
              placeholder="חיפוש לפי שם או אזור"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </label>
          <div className="segmented layout-choices">
            <button
              className="with-tooltip"
              disabled={!connected}
              aria-label="תצוגת כרטיסים"
              aria-pressed={data.display.layout === 'cards'}
              onClick={() => changeDisplay({ layout: 'cards' })}
            >
              <LayoutGrid size={17} />
            </button>
            <button
              className="with-tooltip"
              disabled={!connected}
              aria-label="תצוגת רשימה"
              aria-pressed={data.display.layout === 'list'}
              onClick={() => changeDisplay({ layout: 'list' })}
            >
              <List size={19} />
            </button>
          </div>
        </div>
      </fieldset>
      {!visible.length ? (
        <div className="empty">
          <Snowflake size={32} />
          <strong>{data.devices.length ? 'אין מזגנים שתואמים לסינון' : 'המזגנים יופיעו כאן לאחר הגילוי'}</strong>
          {!viewOnlyPage() && !data.devices.length && (
            <button className="secondary" onClick={addByAddress}>
              הוספה לפי כתובת IP
            </button>
          )}
        </div>
      ) : (
        <div ref={deviceGrid} className={`device-grid ${data.display.layout}`} data-size={data.display.size}>
          {orderedCards.map(d => (
            <DeviceCard
              key={d.id}
              device={d}
              list={data.display.layout === 'list'}
              connected={connected}
              pending={pending.includes(d.id)}
              control={action => void command(d.id, action)}
              favorite={
                viewOnlyPage()
                  ? undefined
                  : () => {
                      void mutate(`/devices/${d.id}`, 'PATCH', {
                        name: d.name,
                        area: d.area,
                        favorite: !d.favorite,
                      }).catch(() => undefined);
                    }
              }
              show={() => open(d.id)}
              showSchedules={() => showSchedules(d.id)}
              openTimer={() => openTimer(d.id)}
              scheduling={data.schedules.filter(s => s.devices.includes(d.id))}
              move={
                connected && visible.length > 1
                  ? direction => {
                      const ids = visible.map(item => item.id);
                      const position = ids.indexOf(d.id);
                      const destination = position + direction;
                      if (destination < 0 || destination >= ids.length) return;
                      ids.splice(position, 1);
                      ids.splice(destination, 0, d.id);
                      saveOrder.current(ids);
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}
      <BulkActions scan={scan} scanning={scanning} connected={connected} powerAll={powerAll} data={data} />
    </section>
  );
}

function Summary({ data, connected }: { data: Overview; connected: boolean }) {
  return (
    <div className="climate-summary" role="group" aria-label="מצב כלל המזגנים">
      <span>
        <LayoutGrid size={14} aria-hidden="true" />
        <strong>{data.devices.length}</strong> מזגנים
      </span>
      {connected && (
        <>
          <span>
            <Power size={14} aria-hidden="true" />
            <strong>{data.devices.filter(d => d.online && d.state.power === 1).length}</strong> פועלים
          </span>
          <span>
            <i className="offline-dot" aria-hidden="true" />
            <strong>{data.devices.filter(d => !d.online).length}</strong> לא זמינים
          </span>
        </>
      )}
      {!connected && (
        <span role="status">
          <i className="offline-dot" aria-hidden="true" />
          ממתין לחיבור לשירות המקומי
        </span>
      )}
    </div>
  );
}

function BulkActions({
  scan,
  scanning,
  connected,
  powerAll,
  data,
}: {
  scan: () => Promise<void>;
  scanning: boolean;
  connected: boolean;
  powerAll: (power: number) => void;
  data: Overview;
}) {
  return (
    <div className="bulk-actions">
      <div className="row-actions">
        {!viewOnlyPage() && (
          <button className="secondary" onClick={() => void scan()} disabled={scanning || !connected}>
            <Radar size={18} />
            {scanning ? 'מחפש…' : 'גילוי מזגנים'}
          </button>
        )}
        <button
          className="secondary"
          onClick={() => powerAll(0)}
          disabled={viewOnlyPage() || !data.devices.length || !connected}
        >
          <Power size={16} />
          כיבוי הכול
        </button>
        <button
          className="primary"
          onClick={() => powerAll(1)}
          disabled={viewOnlyPage() || !data.devices.length || !connected}
        >
          <CirclePower size={16} />
          הפעלת הכול
        </button>
      </div>
      {data.discovery && <small>גילוי אחרון · {clock(data.discovery.time, true)}</small>}
    </div>
  );
}
