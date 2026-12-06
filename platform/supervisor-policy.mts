import { stateId } from './component-state.mts';
import { rejected } from './operation-coordinator.mts';
import { isComponentId } from './runtime-contract.mts';

const actions = ['start', 'stop', 'restart', 'backup', 'rollback', 'restore'] as const;
const queueCommands = ['queue-operation', 'queue-operation-keyed', 'queue-operation-clock'];
const queries = ['status', 'events', 'backups', 'operations', 'support', 'cluster-configuration', ...queueCommands];

function webAction(value: unknown): value is typeof actions[number] {
  return actions.some(action => action === value);
}
function webAllowed(action: unknown, target: unknown): action is typeof actions[number] {
  return webAction(action) && (target !== 'hub' || action === 'backup') && (target !== 'all' || action === 'backup');
}
export function allowedWebCommand(command: string, target: string | undefined) {
  return queries.includes(command) || webAllowed(command, target);
}
export function maintenanceRequest(args: string[], keyed: boolean) {
  const [action, target, backupId] = args;
  const size = action === 'restore' ? 3 : 2;
  const requestId = keyed ? args[size] : undefined;
  if (!webAllowed(action, target) || (!isComponentId(target) && target !== 'all') ||
      (action === 'restore' && !stateId(backupId)) || args.length !== size + Number(keyed) ||
      (keyed && !stateId(requestId))) throw rejected('Invalid maintenance operation');
  return { action, args: args.slice(1, size), requestId };
}
