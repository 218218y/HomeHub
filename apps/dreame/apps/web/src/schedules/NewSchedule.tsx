import { WeekdayPicker } from '../../../../../../shared/ui/react/WeekdayPicker';
import type { ScheduleDraft } from '../../../../packages/api-contracts';
import { Modal } from '../Modal';
import { days } from './choices';
import { DraftOptions, IndependentRooms, RoomChoices, RoomOrder } from './DraftRooms';
import { ScheduleFailure } from './ScheduleFailure';
import type { SchedulesModel } from './useSchedules';

/** The window that builds a new schedule for the map on screen. */
export function NewSchedule({ model, draft }: { model: SchedulesModel; draft: ScheduleDraft }) {
  const { demo, t, list, draftRevision, setDraft, active, revision, independent, canSaveDraft, write } = model;
  return (
    <Modal title={t('scheduleNew')} closeLabel={t('close')} close={() => setDraft(undefined)}>
      <form
        className="schedule-form"
        onSubmit={event => {
          event.preventDefault();
          if (canSaveDraft) void write({ kind: 'add', draft }, draftRevision);
        }}
      >
        <div className="schedule-fields">
          <label>
            {t('scheduleTime')}
            <input
              type="time"
              required
              value={draft.time}
              onChange={e => setDraft({ ...draft, time: e.target.value })}
            />
          </label>
          {demo && (
            <label>
              {t('scheduleDays')}
              <select
                value={String(draft.weekly)}
                onChange={e => setDraft({ ...draft, weekly: e.target.value === 'true' })}
              >
                <option value="true">{t('scheduleWeekly')}</option>
                <option value="false">{t('scheduleOnce')}</option>
              </select>
            </label>
          )}
        </div>
        <WeekdayPicker
          label={t('scheduleDays')}
          names={days.map(day => t(day))}
          buttonClass="secondary-button"
          chosen={day => draft.days[day]!}
          toggle={day => setDraft({ ...draft, days: draft.days.map((on, i) => (i === day ? !on : on)) })}
        />
        <RoomChoices model={model} draft={draft} />
        {draft.rooms.length > 0 && <RoomOrder model={model} draft={draft} />}
        {independent && <IndependentRooms model={model} draft={draft} />}
        <DraftOptions model={model} draft={draft} />
        <ScheduleFailure model={model} />
        {!demo && (draft.floor !== active || draft.mapRevision !== revision || draftRevision !== list?.revision) && (
          <p role="alert" className="feature-error">
            {t('scheduleDraftStale')}
          </p>
        )}
        <button className="primary-button" disabled={!canSaveDraft}>
          {t('saveSetting')}
        </button>
      </form>
    </Modal>
  );
}
