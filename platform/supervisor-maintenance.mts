import { resolve } from 'node:path';
import { stateId } from './component-state.mts';
import { rejected } from './operation-coordinator.mts';
import { argument } from './supervisor-dispatch.mts';
import { commandPolicies } from './supervisor-policy.mts';
import type { CommandHandlers } from './supervisor-dispatch.mts';
import type { createLifecycle } from './lifecycle.mts';
import type { Registry } from './runtime-contract.mts';
import { manageBackups, listBackups, recoveryCopies } from './backup-store.mts';
import { transferComponents } from './backup-contract.mts';
import { restoreBackup } from './restore-service.mts';

type Lifecycle = ReturnType<typeof createLifecycle>;
type RunMaintenance = <T>(targets: string[], action: string, task: () => Promise<T>) => Promise<T>;
type Recovery = Parameters<typeof restoreBackup>[4];

export function backupCommands({
  registry,
  runMaintenance,
  lifecycle,
  recovery,
}: {
  registry: Registry;
  runMaintenance: RunMaintenance;
  lifecycle: Lifecycle;
  recovery: Recovery;
}): CommandHandlers<'backup'> {
  const ids = Object.keys(registry.apps);
  function targets(id: string) {
    if (id === 'all') return ids;
    if (!Object.hasOwn(registry.apps, id)) throw rejected('Unknown component');
    return [id];
  }
  function backup(id: string, portable: boolean) {
    const selected = targets(id);
    return runMaintenance(selected, 'backup', () =>
      manageBackups(backups => backups.create(registry, selected, portable)),
    );
  }
  function restore(id: string, backupId: string, portable = false, disaster = false, transfer = false) {
    if (!stateId(backupId)) throw rejected('Invalid backup ID');
    return runMaintenance(targets(id), 'restore', () =>
      manageBackups(backups =>
        restoreBackup(registry, backups, { id, backupId, portable, disaster, transfer }, lifecycle, recovery),
      ),
    );
  }
  return {
    backups: () => listBackups(),
    'recovery-copies': () => recoveryCopies(),
    'restore-recovery': async () => {
      if (recovery.report.status !== 'clear') await recovery.check(false, false);
      return recovery.report;
    },
    backup: args => backup(argument(args, 0), false),
    'backup-portable': args => backup(argument(args, 0), true),
    'transfer-create': args => {
      const id = argument(args, 0);
      if (id !== 'all' && !transferComponents.includes(id))
        throw rejected('Use transfer-create all or a supported device component.');
      const selected = id === 'all' ? ids.filter(name => transferComponents.includes(name)) : [id];
      return runMaintenance(selected, 'backup', () =>
        manageBackups(backups => backups.create(registry, selected, false, false, true)),
      );
    },
    'transfer-apply': args => {
      const id = argument(args, 0);
      if (args[2] !== 'replace' || (id !== 'all' && !transferComponents.includes(id))) {
        throw rejected(commandPolicies['transfer-apply'].argumentHelp);
      }
      return restore(id, argument(args, 1), false, false, true);
    },
    restore: args => restore(argument(args, 0), argument(args, 1)),
    'restore-portable': args => restore(argument(args, 0), argument(args, 1), true),
    'restore-disaster': args => {
      if (args[2] !== 'preserve-original' || (args[3] !== undefined && args[3] !== 'portable')) {
        throw rejected(commandPolicies['restore-disaster'].argumentHelp);
      }
      return restore(argument(args, 0), argument(args, 1), args[3] === 'portable', true);
    },
  };
}

export function lifecycleCommands(
  registry: Registry,
  lifecycle: Lifecycle,
  shutdown: () => Promise<unknown>,
): CommandHandlers<'lifecycle'> {
  function component(args: string[]) {
    const id = argument(args, 0);
    if (!Object.hasOwn(registry.apps, id)) throw rejected('Unknown component');
    return id;
  }
  function source(args: string[]) {
    const path = argument(args, 1);
    if (!path.trim()) throw rejected('A source package path is required');
    return resolve(path);
  }
  return {
    shutdown: () => shutdown(),
    install: args => lifecycle.update(component(args), source(args), false),
    update: args => lifecycle.update(component(args), source(args), true),
    repair: args => lifecycle.repair(component(args), source(args)),
    start: args => lifecycle.change(component(args), 'start'),
    stop: args => lifecycle.change(component(args), 'stop'),
    restart: args => lifecycle.change(component(args), 'restart'),
    rollback: (args, mode) => lifecycle.rollback(component(args), mode === 'operator' ? args[1] : undefined),
    migrate: args => lifecycle.migrate(component(args), source(args), args[2], args[3]),
  };
}
