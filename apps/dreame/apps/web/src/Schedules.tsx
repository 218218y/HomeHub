import { CalendarPlus, RefreshCw } from 'lucide-react';
import { DeleteSchedule } from './schedules/DeleteSchedule';
import { NewSchedule } from './schedules/NewSchedule';
import { RoomsEditor } from './schedules/RoomsEditor';
import { ScheduleRow } from './schedules/ScheduleRow';
import { TimingEditor } from './schedules/TimingEditor';
import { useSchedules, type SchedulesProps } from './schedules/useSchedules';

export function Schedules(props: SchedulesProps & { openJournal: () => void }) {
  const model = useSchedules(props);
  const {
    demo,
    t,
    list,
    draft,
    timing,
    roomEdit,
    deleteId,
    busy,
    failed,
    blocked,
    locked,
    online,
    canAdd,
    reload,
    add,
  } = model;
  const { openJournal } = props;
  return (
    <section className="panel detail schedule-panel">
      <div className="feature-toolbar">
        <button
          type="button"
          className="primary-button"
          disabled={!online || !list?.supported || !canAdd || locked}
          onClick={add}
        >
          <CalendarPlus size={17} />
          {t('scheduleNew')}
        </button>
        <button type="button" className="secondary-button" disabled={!online || busy} onClick={reload}>
          <RefreshCw size={15} />
          {t('refreshList')}
        </button>
      </div>
      {failed && (
        <p role="alert" className="feature-error">
          {t('scheduleError')}
        </p>
      )}
      {!demo && list?.supported && <p>{t('scheduleExperimental')}</p>}
      {blocked && (
        <div role="status">
          <p>{t('scheduleBlocked')}</p>
          <button type="button" className="secondary-button" onClick={openJournal}>
            {t('commandJournal')}
          </button>
        </div>
      )}
      {!online || list?.supported === false ? (
        <p>{t('scheduleUnavailable')}</p>
      ) : !list && !failed ? (
        <p role="status">{t('loading')}</p>
      ) : null}
      {list?.supported && list.items.length === 0 && <p>{t('scheduleEmpty')}</p>}
      {list?.supported && !canAdd && <p>{t('scheduleNeedsMap')}</p>}
      <ul className="schedule-list">
        {online && list?.items.map(item => <ScheduleRow key={item.id} model={model} item={item} />)}
      </ul>
      {draft && <NewSchedule model={model} draft={draft} />}
      {timing && <TimingEditor model={model} timing={timing} />}
      {roomEdit && <RoomsEditor model={model} roomEdit={roomEdit} />}
      {deleteId != null && <DeleteSchedule model={model} id={deleteId} />}
    </section>
  );
}
