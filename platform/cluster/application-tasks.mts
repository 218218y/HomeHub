import type { SyncTask } from '../application-sync.mts';
import { aircareScheduleEndpoint, aircareScheduleMinute, syncAircareSchedules } from './aircare-schedules.mts';
import { cameraRuleMinute, syncCameraRules } from './camera-rule-replica.mts';
import { syncCameraAngles } from './camera-angles-replica.mts';
import { syncCameraPresentation } from './camera-presentation-replica.mts';
import { syncClimateTimers } from './climate-timers-replica.mts';
import { syncDreameAliases } from './dreame-alias-replica.mts';
import { syncDreameCleaningDefaults } from './dreame-cleaning-defaults.mts';
import { syncDreameDefaultDevice } from './dreame-default-device-replica.mts';
import { householdScheduleRequests, syncHouseholdSchedules } from './household-schedules.mts';
import { syncSwitcherLog } from './switcher-log-replica.mts';

// Everything the applications share through the cloud. A new kind of shared data is added here; the
// supervisor and its loop do not change.

function householdSchedules(adapter: 'climate' | 'lighting'): SyncTask {
  return {
    component: adapter,
    scope: adapter,
    // The application asks for a claim through request files.
    files: ['household-schedules-edits.json', 'household-schedule-requests'],
    timed: 'household-schedules-cloud.json',
    async read(folder, api, rank) {
      await householdScheduleRequests(folder, adapter, api);
      const complete = await syncHouseholdSchedules(folder, adapter, api, rank);
      await householdScheduleRequests(folder, adapter, api);
      return complete;
    },
  };
}

export function applicationTasks(ports: { aircare: number; camera?: number }): SyncTask[] {
  return [
    { component: 'dreame', scope: 'dreame-default', files: ['default-device.json'], read: syncDreameDefaultDevice },
    { component: 'dreame', scope: 'dreame-alias', files: ['shortcut-alias-sync'], read: syncDreameAliases },
    {
      component: 'dreame',
      scope: 'dreame-cleaning',
      files: ['cleaning-defaults.json'],
      read: syncDreameCleaningDefaults,
    },
    householdSchedules('climate'),
    householdSchedules('lighting'),
    {
      component: 'climate',
      scope: 'climate-timers',
      files: ['climate-timers-edits.json'],
      timed: 'climate-timers-cloud.json',
      read: syncClimateTimers,
    },
    {
      component: 'aircare',
      scope: 'aircare',
      files: ['aircare-schedule-edits.json'],
      timed: 'aircare-schedule-cloud.json',
      // A schedule fires in the first seconds of its minute, so that minute always reads the cloud.
      urgent: aircareScheduleMinute,
      spacing: 2500,
      read: (folder, api, rank) => syncAircareSchedules(folder, api, aircareScheduleEndpoint(ports.aircare), rank),
    },
    // The application offers at most one batch in a quarter of an hour.
    { component: 'switcher', scope: 'switcher-log', files: ['switcher-log-outbox.json'], read: syncSwitcherLog },
    {
      component: 'camera',
      scope: 'camera',
      files: ['camera-presentation.json', 'camera-angles.json', 'camera-rules.json'],
      urgent: cameraRuleMinute,
      spacing: 3000,
      async read(folder, api, rank) {
        const presented = await syncCameraPresentation(folder, api);
        const angles = await syncCameraAngles(folder, api);
        if (!ports.camera) return angles && presented;
        return (await syncCameraRules(folder, api, ports.camera, rank)) && angles && presented;
      },
    },
  ];
}
