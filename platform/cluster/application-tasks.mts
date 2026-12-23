import type { SyncTask } from '../application-sync.mts';
import { aircareScheduleEndpoint, aircareScheduleMinute, syncAircareSchedules } from './aircare-schedules.mts';
import { syncCameraPresentation } from './camera-presentation-replica.mts';
import { syncDreameAliases } from './dreame-alias-replica.mts';
import { syncDreameCleaningDefaults } from './dreame-cleaning-defaults.mts';
import { syncDreameDefaultDevice } from './dreame-default-device-replica.mts';
import { householdScheduleRequests, syncHouseholdSchedules } from './household-schedules.mts';

// Everything the applications share through the cloud. A new kind of shared data is added here; the
// supervisor and its loop do not change.

function householdSchedules(adapter: 'climate' | 'lighting'): SyncTask {
  return {
    component: adapter,
    scope: adapter,
    // The application asks for a claim through request files.
    files: ['household-schedules-edits.json', 'household-schedule-requests'],
    timed: 'household-schedules-cloud.json',
    async read(folder, api) {
      await householdScheduleRequests(folder, adapter, api);
      const complete = await syncHouseholdSchedules(folder, adapter, api);
      await householdScheduleRequests(folder, adapter, api);
      return complete;
    },
  };
}

export function applicationTasks(ports: { aircare: number }): SyncTask[] {
  return [
    { component: 'dreame', scope: 'dreame-default', files: ['default-device.json'], read: syncDreameDefaultDevice },
    {
      component: 'dreame',
      scope: 'dreame-alias',
      files: ['shortcut-aliases', 'shortcut-alias-sync'],
      read: syncDreameAliases,
    },
    {
      component: 'dreame',
      scope: 'dreame-cleaning',
      files: ['cleaning-defaults.json'],
      read: syncDreameCleaningDefaults,
    },
    householdSchedules('climate'),
    householdSchedules('lighting'),
    {
      component: 'aircare',
      scope: 'aircare',
      files: ['aircare-schedule-edits.json'],
      timed: 'aircare-schedule-cloud.json',
      // A schedule fires in the first seconds of its minute, so that minute always reads the cloud.
      urgent: aircareScheduleMinute,
      spacing: 2500,
      read: (folder, api) => syncAircareSchedules(folder, api, aircareScheduleEndpoint(ports.aircare)),
    },
    {
      component: 'camera',
      scope: 'camera',
      files: ['camera-presentation.json'],
      read: syncCameraPresentation,
    },
  ];
}
