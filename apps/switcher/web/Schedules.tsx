import { useState } from 'react';
import { CardActions, DayMarks } from '../../../shared/ui/react/device-screens.tsx';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { nearTime } from '../../../shared/ui/react/near-time.ts';
import { useConfirmation } from '../../../shared/ui/react/useConfirmation.tsx';
import type { Device, Slot } from './contracts.ts';
import { heading } from './format.ts';
import { lengthText } from '../../../shared/ui/react/length-text.ts';
import { Icon } from './icons.tsx';
import { emptyDraft, ScheduleEditor, type Editing } from './ScheduleEditor.tsx';
import { lengthOf, overlaps } from './schedule-plan.ts';
import { ScheduleWeek, type WeekItem } from './ScheduleWeek.tsx';
import { old, useSchedules, type Reading } from './useSchedules.ts';

type Row = Reading & { device: Device; tone: number };

/** The page of the schedules of every device. The editor of the one that is open takes its place. */
export function Schedules({
  devices,
  shown,
  show,
  connected,
  viewOnly,
  operation,
}: {
  devices: Device[];
  /** The one device whose schedules are in sight, or all of them. */
  shown: string | undefined;
  show: (device: string | undefined) => void;
  connected: boolean;
  viewOnly: boolean;
  operation: ReturnType<typeof useOperation>;
}) {
  const { ask, confirmation } = useConfirmation();
  const [editing, setEditing] = useState<Editing>();
  const keepers = devices.filter(device => device.schedules);
  const { readings, reading, refresh, change } = useSchedules(keepers, connected, operation);
  // The colour belongs to the device, whatever the order in which the devices are shown.
  const tones = keepers.map(device => device.id).sort();
  const toneOf = (id: string) => tones.indexOf(id) % 6;
  const only = keepers.some(device => device.id === shown) ? shown : undefined;
  const rows = keepers
    .filter(device => !only || device.id === only)
    .map((device): Row => ({ device, tone: toneOf(device.id), ...readings[device.id] }));
  const writable = (device: Device) =>
    connected && device.online && !viewOnly && !operation.busy && readings[device.id]?.plan !== undefined;

  if (editing) {
    const device = keepers.find(item => item.id === editing.device);
    const plan = readings[editing.device]?.plan;
    return (
      <>
        <ScheduleEditor
          editing={editing}
          devices={keepers}
          tone={toneOf(editing.device)}
          plan={plan}
          choose={id => setEditing({ ...editing, device: id })}
          disabled={!device || !writable(device)}
          close={() => setEditing(undefined)}
          save={async draft => {
            if (!device || !plan) return;
            const slot = editing.id === undefined ? '' : '/' + editing.id;
            const body = { ...draft, revision: plan.revision };
            if (await change(device, slot, slot ? 'PUT' : 'POST', body)) setEditing(undefined);
          }}
        />
        {confirmation}
      </>
    );
  }
  const first = rows.find(row => writable(row.device))?.device;
  return (
    <section className="screen">
      <header className="screen-head">
        <div>
          <h2 data-page-entry>תזמונים</h2>
          <p>התזמונים נשמרים ומופעלים במכשיר עצמו, גם כשהמחשב כבוי. השעות לפי שעון ישראל.</p>
        </div>
        <div className="actions">
          <button disabled={!connected || reading || operation.busy} onClick={refresh}>
            <Icon name="refresh" />
            רענון מהמכשירים
          </button>
          {!viewOnly && (
            <button
              className="primary"
              disabled={!first}
              onClick={() => first && setEditing({ device: first.id, draft: emptyDraft })}
            >
              <Icon name="add" />
              תזמון חדש
            </button>
          )}
        </div>
      </header>
      {keepers.length > 1 && (
        <div className="device-choice" role="group" aria-label="בחירת מכשיר">
          <button aria-pressed={!only} onClick={() => show(undefined)}>
            כל המכשירים
          </button>
          {keepers.map(device => (
            <button key={device.id} aria-pressed={only === device.id} onClick={() => show(device.id)}>
              <i className="tone" data-tone={toneOf(device.id)} />
              <bdi>{heading(device)}</bdi>
            </button>
          ))}
        </div>
      )}
      <Week
        rows={rows}
        edit={(row, item) => setEditing({ device: row.device.id, id: item.id, draft: item })}
        viewOnly={viewOnly}
      />
      {rows.map(row => (
        <DeviceSlots
          key={row.device.id}
          row={row}
          titled={keepers.length > 1}
          loading={reading}
          disabled={!writable(row.device)}
          edit={(draft, id) => setEditing({ device: row.device.id, draft, ...(id !== undefined && { id }) })}
          toggle={async item => {
            const crowded = !item.enabled && item.days.length > 0 && overlaps(item, row.plan?.items ?? [], item.id);
            if (crowded && !(await ask(`להפעיל את התזמון ${item.start}–${item.end}? הוא חופף לתזמון פעיל אחר במכשיר.`)))
              return;
            void change(row.device, '/' + item.id, 'PATCH', { revision: row.plan?.revision, enabled: !item.enabled });
          }}
          remove={async item => {
            if (await ask(`למחוק את התזמון ${item.start}–${item.end} מהמכשיר?`))
              void change(row.device, '/' + item.id, 'DELETE', { revision: row.plan?.revision });
          }}
        />
      ))}
      {!keepers.length && <p className="empty">אין מכשירים מחוברים ששומרים תזמונים.</p>}
      {confirmation}
    </section>
  );
}

function Week({ rows, edit, viewOnly }: { rows: Row[]; edit: (row: Row, item: Slot) => void; viewOnly: boolean }) {
  const items = rows.flatMap(row =>
    (row.plan?.items ?? [])
      .filter(item => item.days.length > 0)
      .map((item): WeekItem => ({
        ...item,
        key: row.device.id + '/' + item.id,
        name: heading(row.device),
        tone: row.tone,
        open: item.editable && !viewOnly && row.device.online ? () => edit(row, item) : undefined,
      })),
  );
  if (!items.length) return null;
  return (
    <section className="panel" aria-label="השבוע">
      <ScheduleWeek items={items} label="התזמונים בשבוע" />
    </section>
  );
}

/** When the device was read, for a list that is old or could not be read again. */
function readingNote({ error, plan }: Row, loading: boolean) {
  const readAt = plan && nearTime(plan.read_at * 1000);
  if (error) return error + (readAt ? ' מוצגת הרשימה שנקראה ' + readAt + '.' : '');
  if (!readAt) return loading ? 'קורא את התזמונים מהמכשיר…' : 'רשימת התזמונים טרם נקראה.';
  return 'נקרא מהמכשיר ' + readAt;
}

function DeviceSlots({
  row,
  titled,
  loading,
  disabled,
  edit,
  toggle,
  remove,
}: {
  row: Row;
  titled: boolean;
  loading: boolean;
  disabled: boolean;
  edit: (draft: Slot, id?: string) => void;
  toggle: (item: Slot) => void;
  remove: (item: Slot) => void;
}) {
  const { plan, error } = row;
  return (
    <section className="device-slots" aria-label={'התזמונים של ' + heading(row.device)}>
      <header>
        {titled && (
          <h3>
            <i className="tone" data-tone={row.tone} />
            <bdi>{heading(row.device)}</bdi>
          </h3>
        )}
        <p role="status" data-old={Boolean(error || (plan && old(plan)))}>
          {readingNote(row, loading)}
        </p>
      </header>
      {plan?.items.length === 0 && <p className="empty">אין תזמונים במכשיר.</p>}
      <div className="slot-grid">
        {plan?.items.map(item => (
          <SlotCard
            key={item.id}
            item={item}
            disabled={disabled}
            toggle={() => toggle(item)}
            edit={item.editable ? () => edit(item, item.id) : undefined}
            copy={item.days.length ? () => edit(item) : undefined}
            remove={() => remove(item)}
          />
        ))}
      </div>
    </section>
  );
}

function SlotCard({
  item,
  disabled,
  toggle,
  edit,
  copy,
  remove,
}: {
  item: Slot;
  disabled: boolean;
  toggle: () => void;
  edit: (() => void) | undefined;
  copy: (() => void) | undefined;
  remove: () => void;
}) {
  // The device has sixteen places for schedules. What stands beyond them can only be shown.
  const fixed = disabled || Number(item.id) > 15;
  const past = item.end_at !== null && Date.parse(item.end_at) < Date.now();
  const notes = [
    item.start_at && item.end_at
      ? past
        ? 'חלף'
        : 'חד־פעמי · ' + nearTime(Date.parse(item.start_at))
      : 'פועל ' + lengthText(lengthOf(item)),
    !item.start_at && item.end < item.start && 'נכבה למחרת',
    !item.enabled && 'מושבת',
  ];
  return (
    <article className="slot" aria-label={`תזמון ${item.start} עד ${item.end}`} data-enabled={item.enabled && !past}>
      <div className="slot-when">
        <strong dir="ltr">
          {item.start}–{item.end}
        </strong>
        {item.days.length > 0 && <DayMarks days={item.days} />}
      </div>
      <button
        className="switch"
        role="switch"
        aria-label={`תזמון ${item.start} עד ${item.end}`}
        aria-checked={item.enabled}
        disabled={fixed}
        onClick={toggle}
      />
      <footer className="card-actions">
        <p>{notes.filter(Boolean).join(' · ')}</p>
        <CardActions disabled={fixed} edit={edit} copy={copy} remove={remove} />
      </footer>
    </article>
  );
}
