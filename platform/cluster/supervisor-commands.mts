import { shadowConfiguration } from './agent.mts';
import type { ShadowAgent } from './agent.mts';
import type { LightingPilot } from './lighting-pilot.mts';
import { inspectLightingPower, observationAddress, observeDevice } from './device-observation.mts';
import { previewWindow, schedulePreview } from './schedule-preview.mts';
import { isUuid } from './control-plane.mts';
import { dreameKey, dreameScope } from './dreame-sync.mts';
import type { DreameReplica } from './dreame-replica.mts';
import type { DreameCloudPilot } from './dreame-cloud-pilot.mts';
import type { DreameHistoryWorker } from './dreame-history-run.mts';
import { hostname } from 'node:os';
import { simulateDreameHandoff } from './dreame-lan.mts';
import { rejected } from '../operation-coordinator.mts';
import { argument } from '../supervisor-dispatch.mts';
import type { CommandHandlers } from '../supervisor-dispatch.mts';

type Services = {
  agent: ShadowAgent;
  dreame: DreameReplica;
  dreamePilot: DreameCloudPilot;
  dreameHistory: DreameHistoryWorker;
  historyContext: () => Parameters<DreameHistoryWorker['command']>[0];
  pilot: LightingPilot;
  pilotStatus: () => ReturnType<LightingPilot['status']>;
  ids: string[];
  runMaintenance: <T>(targets: string[], action: string, task: () => Promise<T>) => Promise<T>;
  ensureEnrollmentReady: () => Promise<void>;
  shutdownGateway: () => void;
  executable: (
    id: string,
    capability: 'clusterPowerPreflight' | 'clusterObservation' | 'clusterSchedulePreview',
  ) => Promise<string>;
};

export function clusterCommands({
  agent,
  dreame,
  dreamePilot,
  dreameHistory,
  historyContext,
  pilot,
  pilotStatus,
  ids,
  runMaintenance,
  ensureEnrollmentReady,
  shutdownGateway,
  executable,
}: Services): CommandHandlers<'cluster'> {
  async function observe(args: string[], powerPreflight: boolean) {
    const [id, value] = args;
    const command = powerPreflight ? 'cluster-power-preflight' : 'cluster-observe';
    if ((id !== 'lighting' && (powerPreflight || id !== 'climate')) || !isUuid(value)) {
      throw rejected(
        powerPreflight
          ? 'Use cluster-power-preflight lighting CATALOG_DEVICE_ID PRIVATE_IPV4.'
          : 'Use cluster-observe climate|lighting CATALOG_DEVICE_ID PRIVATE_IPV4.',
      );
    }
    let address: string;
    try {
      address = observationAddress(argument(args, 2));
    } catch {
      throw rejected('Select a private IPv4 address.');
    }
    return runMaintenance([id], command, async () => {
      const binding = agent.shadowDevice(id, value);
      if (!binding) throw rejected('Synchronize an approved shadow installation before observing a catalog device.');
      const pilotRead = powerPreflight ? pilot.inspect(value, address) : null;
      const observation = powerPreflight
        ? {
            mainPower: await (pilotRead ??
              inspectLightingPower(await executable(id, 'clusterPowerPreflight'), binding.vendorRef, address)),
          }
        : { capabilities: await observeDevice(await executable(id, 'clusterObservation'), binding.vendorRef, address) };
      if (agent.shadowDevice(id, value)?.revision !== binding.revision)
        throw rejected('The catalog changed during observation.');
      return {
        deviceId: value,
        vendorRef: binding.vendorRef,
        catalogRevision: binding.revision,
        observedAt: new Date().toISOString(),
        ...observation,
        writeReady: false,
      };
    });
  }
  return {
    'cluster-status': () => ({
      ...agent.status(),
      lightingPilot: pilotStatus(),
      dreameReplica: dreame.status(),
      dreameHistory: dreameHistory.status(),
    }),
    'cluster-configuration': () => ({ apiVersion: 1, data: agent.configuration() }),
    'cluster-shadow': args => {
      let settings;
      try {
        settings = shadowConfiguration(argument(args, 0), argument(args, 1), argument(args, 2), argument(args, 3));
      } catch {
        throw rejected('Invalid shadow project, home, publishable key or computer name.');
      }
      if (agent.shadow || agent.configured) throw rejected('This installation already has a cluster enrollment.');
      return runMaintenance(ids, 'cluster-shadow', async () => {
        await ensureEnrollmentReady();
        await agent.configure(settings);
        shutdownGateway();
        return agent.status();
      });
    },
    'cluster-dreame-sync': args => {
      const [origin, home, publishableKey, sharedDevice, localDevice, floor, mode, secret] = args;
      return runMaintenance(['dreame'], 'cluster-dreame-sync', async () => {
        try {
          const scope = dreameScope(origin, home, sharedDevice, floor);
          if (!publishableKey || !isUuid(localDevice) || (mode !== 'pull' && mode !== 'edit') || !secret)
            throw new Error();
          dreameKey(secret).fill(0);
          await agent.configureReplica(shadowConfiguration(scope.origin, scope.home, publishableKey, hostname()));
          await dreame.configure({ ...scope, localDevice, publish: mode === 'edit' }, secret);
          return dreame.status();
        } catch {
          throw rejected('Dreame sync setup failed. Check the installation, project, scope and sync key.');
        }
      });
    },
    'cluster-dreame-sync-mode': args => {
      const mode = argument(args, 0);
      if (mode !== 'edit' && mode !== 'pull') throw rejected('Use cluster-dreame-sync-mode edit|pull.');
      return runMaintenance(['dreame'], 'cluster-dreame-sync-mode', async () => {
        try {
          return await dreame.setMode(mode);
        } catch {
          throw rejected('Configure the Dreame replica before changing its sync mode.');
        }
      });
    },
    'cluster-dreame-handoff': async args => {
      const [operation, device, total] = args;
      const api = agent.dreameLanApi();
      if (!api || !isUuid(device))
        throw rejected(
          'Dreame handoff simulation requires an approved LAN shadow installation and a synthetic device ID.',
        );
      try {
        return await simulateDreameHandoff(api, device, operation, total);
      } catch {
        throw rejected('Dreame LAN handoff simulation could not advance. Check the binding and current run state.');
      }
    },
    'cluster-dreame-cloud-pilot': async args => {
      try {
        return await dreamePilot.command(agent.dreameCloudPilotContext(), args[0], args[1]);
      } catch {
        throw rejected(
          'Dreame cloud simulation could not advance. Check the migration, node grant, pilot role and current state.',
        );
      }
    },
    'cluster-dreame-run': async args => {
      try {
        return await dreameHistory.command(historyContext(), args[0], args[1], args[2], args[3]);
      } catch {
        throw rejected(
          'Dreame coordinated run requires an approved history binding, a connected device and a valid command. Use status to check the current run.',
        );
      }
    },
    'cluster-pair': async args => {
      if (!agent.configured) throw rejected('Configure a cluster installation before signing in a node.');
      try {
        return await agent.pair(argument(args, 0), argument(args, 1));
      } catch {
        throw rejected(
          'Pairing failed. Check the assigned node account, project and home, or try again after synchronization.',
        );
      }
    },
    'cluster-sign-out': () => {
      if (!agent.configured) throw rejected('Cluster enrollment is required.');
      return runMaintenance(['lighting'], 'cluster-sign-out', async () => {
        await agent.signOut();
        return agent.status();
      });
    },
    'cluster-pause': async args => {
      if (!agent.configured) throw rejected('Cluster enrollment is required.');
      if (args.length === 1 && args[0] !== 'force') throw rejected('Use cluster-pause or cluster-pause force.');
      const run = dreameHistory.status().run;
      if (args[0] !== 'force' && run && run.state !== 'complete' && run.state !== 'cancelled') {
        throw rejected('A Dreame run is still in progress. Finish or cancel it first, or use cluster-pause force.');
      }
      await agent.pause();
      return agent.status();
    },
    'cluster-resume': async () => {
      if (!agent.configured) throw rejected('Cluster enrollment is required.');
      await agent.resume();
      return agent.status();
    },
    'cluster-lighting-pilot': args => {
      const [id, value] = args;
      if (
        !agent.shadow ||
        !((id === 'disable' && args.length === 1) || (id === 'enable' && args.length === 3 && isUuid(value)))
      ) {
        throw rejected(
          'Use cluster-lighting-pilot enable CATALOG_DEVICE_ID PRIVATE_IPV4 or cluster-lighting-pilot disable.',
        );
      }
      return runMaintenance(['lighting'], 'cluster-lighting-pilot', async () => {
        if (id === 'disable') await pilot.disable();
        else {
          try {
            await pilot.enable(argument(args, 1), observationAddress(argument(args, 2)));
          } catch {
            throw rejected(
              'Lighting pilot readiness failed. Check sync, owner approval, the sealed component and the verified LAN device.',
            );
          }
        }
        return pilot.status();
      });
    },
    'cluster-observe': args => observe(args, false),
    'cluster-power-preflight': args => observe(args, true),
    'cluster-plan': args => {
      const [id, value, third] = args;
      if (id !== 'climate' && id !== 'lighting')
        throw rejected('Use cluster-plan climate|lighting [AFTER_UTC THROUGH_UTC].');
      let window;
      try {
        window = previewWindow(value, third);
      } catch (error) {
        throw rejected(error instanceof Error ? error.message : 'Invalid preview window');
      }
      return runMaintenance([id], 'cluster-plan', async () => {
        const input = agent.planInput(id);
        if (!input) throw rejected('Synchronize an approved shadow installation before previewing schedules.');
        const path = await executable(id, 'clusterSchedulePreview');
        let result;
        try {
          result = await schedulePreview(path, { ...input, ...window });
        } catch (error) {
          throw rejected(error instanceof Error ? error.message : 'Schedule preview failed');
        }
        const current = agent.planInput(id);
        if (
          !current ||
          current.catalog.cursor !== input.catalog.cursor ||
          current.definitions.cursor !== input.definitions.cursor
        ) {
          throw rejected('The shared configuration changed during the preview. Run it again.');
        }
        return result;
      });
    },
  };
}
