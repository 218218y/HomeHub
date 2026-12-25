import { Fragment, useRef, useState } from 'react';
import type { DeviceSetting, DndTaskList } from '../../../../packages/api-contracts';
import { DailySchedule } from './DailySchedule';
import type { RowProps } from './types';

/** The quiet tasks that the robot keeps. */
export function QuietWindows({ list, disabled, t, save }: { list: DndTaskList } & RowProps) {
  // Parent keys this component by the complete device list revision. A new
  // observation discards both unsaved edits and pending delete confirmation.
  const [creating, setCreating] = useState(false);
  const [deleteId, setDeleteId] = useState<number>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const locked = disabled || saving;
  async function write(setting: DeviceSetting) {
    if (locked || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      return await save(setting);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  return (
    <>
      <h3>{t('dndSchedule')}</h3>
      <p className="info-copy">{t('dndTaskListHint')}</p>
      {list.tasks.length === 0 && <p className="info-copy">{t('dndNoTasks')}</p>}
      {list.tasks.map(task => (
        <Fragment key={task.id}>
          <DailySchedule
            current={task}
            task={{ id: task.id, weekdays: task.weekdays, revision: list.revision }}
            disabled={locked || deleteId != null || creating}
            t={t}
            save={write}
          />
          {list.managementSupported === true &&
            (deleteId === task.id ? (
              <div className="dnd-task-actions" role="group" aria-label={`${t('dndDeleteTask')} ${task.id}`}>
                <p>
                  {t('dndDeleteConfirm')} <bdi>{task.id}</bdi>
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked}
                  onClick={() => setDeleteId(undefined)}
                >
                  {t('cancelEdit')}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked}
                  onClick={() => {
                    void write({ kind: 'dndTaskDelete', value: { id: task.id, revision: list.revision } }).then(() =>
                      setDeleteId(undefined),
                    );
                  }}
                >
                  {t('dndConfirmDelete')}
                </button>
              </div>
            ) : (
              <div className="dnd-task-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={locked || deleteId != null || creating}
                  aria-label={`${t('dndDeleteTask')} ${task.id}`}
                  onClick={() => setDeleteId(task.id)}
                >
                  {t('dndDeleteTask')}
                </button>
              </div>
            ))}
        </Fragment>
      ))}
      {list.managementSupported === true &&
        (creating ? (
          <DailySchedule
            current={{ enabled: true, start: '22:00', end: '08:00' }}
            createRevision={list.revision}
            cancelCreate={() => setCreating(false)}
            disabled={locked}
            t={t}
            save={write}
          />
        ) : (
          <div className="dnd-task-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={
                locked ||
                deleteId != null ||
                list.tasks.length >= 128 ||
                list.tasks.some(task => task.id === 0xffffffff)
              }
              onClick={() => setCreating(true)}
            >
              {t('dndNewTask')}
            </button>
          </div>
        ))}
    </>
  );
}
