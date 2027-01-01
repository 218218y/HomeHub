import { stateId } from './component-state.mts';
import { rejected } from './operation-coordinator.mts';
import { isComponentId } from './runtime-contract.mts';
import type { Access } from './rpc.mts';

const webUiHelp =
  'Use web-ui status, configure SOURCE PUBLIC_KEY MIN_SEQUENCE [MINUTES], refresh, import DIRECTORY, rollback, factory, or disable';
const actions = ['start', 'stop', 'restart', 'backup', 'rollback', 'restore'] as const;
type Action = (typeof actions)[number];
type Group = 'query' | 'cluster' | 'gateway' | 'maintenance' | 'lifecycle' | 'backup' | 'dev' | 'rules';
type Policy = {
  group: Group;
  arity: readonly number[];
  argumentHelp?: string;
  web?: 'allowed' | 'action';
  trial?: true;
  shadow?: 'deny' | 'hub';
};

// One explicit, deny-by-default command inventory. Operator permissions do not
// imply web permissions; component registration does not grant new commands.
// The wire envelope remains v1 ({command,args}); semantic validation stays
// with the owning service where it depends on device or persisted state.
export const commandPolicies = {
  ping: { group: 'query', arity: [0], trial: true },
  status: { group: 'query', arity: [0], web: 'allowed', trial: true },
  support: { group: 'query', arity: [0], web: 'allowed', trial: true },
  events: { group: 'query', arity: [0], web: 'allowed' },
  problems: { group: 'query', arity: [0], web: 'allowed' },
  'problems-seen': { group: 'query', arity: [1], web: 'allowed' },
  'cluster-status': { group: 'cluster', arity: [0] },
  'cluster-configuration': { group: 'cluster', arity: [0], web: 'allowed' },
  'cluster-shadow': { group: 'cluster', arity: [4] },
  'cluster-dreame-sync': { group: 'cluster', arity: [8] },
  'cluster-dreame-sync-mode': { group: 'cluster', arity: [1] },
  'cluster-dreame-handoff': { group: 'cluster', arity: [2, 3] },
  'cluster-dreame-run': { group: 'cluster', arity: [1, 2, 3, 4], shadow: 'deny' },
  'cluster-pair': { group: 'cluster', arity: [2] },
  'cluster-sign-out': { group: 'cluster', arity: [0] },
  'cluster-pause': { group: 'cluster', arity: [0, 1] },
  'cluster-resume': { group: 'cluster', arity: [0] },
  'cluster-observe': { group: 'cluster', arity: [3] },
  'cluster-plan': { group: 'cluster', arity: [1, 3] },
  'home-rules': { group: 'rules', arity: [0], web: 'allowed' },
  'home-rule-runs': { group: 'rules', arity: [0], web: 'allowed' },
  'home-rule-change': { group: 'rules', arity: [3], web: 'allowed', shadow: 'deny' },
  'home-rule-run': { group: 'rules', arity: [1], web: 'allowed', shadow: 'deny' },
  'lan-status': { group: 'gateway', arity: [0], trial: true },
  'open-target': { group: 'query', arity: [0], trial: true },
  'open-target-pin': { group: 'gateway', arity: [1] },
  'lan-account': { group: 'gateway', arity: [1, 2, 3, 4], shadow: 'deny' },
  'lan-device': { group: 'gateway', arity: [1, 2], web: 'allowed' },
  'web-ui': { group: 'gateway', arity: [1, 2, 4, 5], shadow: 'deny', argumentHelp: webUiHelp },
  operations: { group: 'maintenance', arity: [0, 1], web: 'allowed' },
  'queue-operation': { group: 'maintenance', arity: [2, 3], web: 'allowed' },
  'queue-operation-keyed': { group: 'maintenance', arity: [3, 4], web: 'allowed' },
  'queue-operation-clock': { group: 'maintenance', arity: [3, 4], web: 'allowed' },
  'dev-lighting-status': { group: 'dev', arity: [0] },
  'dev-lighting-prepare': { group: 'dev', arity: [2], shadow: 'deny' },
  'dev-lighting-release': { group: 'dev', arity: [2] },
  backups: { group: 'backup', arity: [0], web: 'allowed' },
  'recovery-copies': { group: 'backup', arity: [0] },
  'restore-recovery': { group: 'backup', arity: [0] },
  'dreame-shortcuts': { group: 'maintenance', arity: [0, 1], shadow: 'deny' },
  shutdown: { group: 'lifecycle', arity: [0], trial: true },
  backup: { group: 'backup', arity: [1], web: 'action' },
  'backup-portable': { group: 'backup', arity: [1] },
  'transfer-create': { group: 'backup', arity: [1] },
  'transfer-apply': {
    group: 'backup',
    arity: [3],
    shadow: 'deny',
    argumentHelp:
      'Use transfer-apply COMPONENT BACKUP_ID replace. This replaces the selected device data and leaves the component stopped.',
  },
  restore: { group: 'backup', arity: [2], web: 'action', shadow: 'deny' },
  'restore-portable': { group: 'backup', arity: [2], shadow: 'deny' },
  'restore-disaster': {
    group: 'backup',
    arity: [3, 4],
    shadow: 'deny',
    argumentHelp: 'Use restore-disaster COMPONENT BACKUP_ID preserve-original [portable].',
  },
  install: { group: 'lifecycle', arity: [2], shadow: 'hub' },
  update: { group: 'lifecycle', arity: [2], shadow: 'hub' },
  repair: { group: 'lifecycle', arity: [2], shadow: 'hub' },
  start: { group: 'lifecycle', arity: [1], web: 'action', shadow: 'hub' },
  stop: { group: 'lifecycle', arity: [1], web: 'action' },
  restart: { group: 'lifecycle', arity: [1], web: 'action', shadow: 'hub' },
  rollback: { group: 'lifecycle', arity: [1, 2], web: 'action', shadow: 'hub' },
} as const satisfies Record<string, Policy>;
export type Command = keyof typeof commandPolicies;
export type CommandGroup = Group;
export type GroupCommand<G extends Group> = {
  [C in Command]: (typeof commandPolicies)[C]['group'] extends G ? C : never;
}[Command];
export function isCommand(command: unknown): command is Command {
  return typeof command === 'string' && Object.hasOwn(commandPolicies, command);
}
function webAction(value: unknown): value is Action {
  return actions.some(action => action === value);
}
function webAllowed(action: unknown, target: unknown): action is Action {
  return (
    webAction(action) &&
    (target === 'all' ? action === 'backup' : isComponentId(target) && (target !== 'hub' || action === 'backup'))
  );
}
export function allowedWebCommand(command: string, target: string | undefined) {
  if (!isCommand(command)) return false;
  const policy: Policy = commandPolicies[command];
  return policy.web === 'allowed' || (policy.web === 'action' && webAllowed(command, target));
}
export function maintenanceRequest(args: string[], keyed: boolean) {
  const [action, target, backupId] = args;
  const size = action === 'restore' ? 3 : 2;
  const requestId = keyed ? args[size] : undefined;
  if (
    !webAllowed(action, target) ||
    (action === 'restore' && !stateId(backupId)) ||
    args.length !== size + Number(keyed) ||
    (keyed && !stateId(requestId))
  )
    throw rejected('Invalid maintenance operation');
  return { action, args: args.slice(1, size), requestId };
}

export function requireCommand(command: string, args: string[], mode: Access): Command {
  if (mode === 'web' && !allowedWebCommand(command, args[0])) throw rejected('Forbidden');
  if (!isCommand(command)) throw rejected('Unknown operation');
  const policy: Policy = commandPolicies[command];
  if (!policy.arity.includes(args.length) || (mode === 'web' && command === 'rollback' && args.length !== 1)) {
    throw rejected(policy.argumentHelp ?? 'Invalid command arguments');
  }
  if (policy.web === 'action' && mode === 'web') maintenanceRequest([command, ...args], false);
  if (command === 'lan-account') {
    const [action] = args;
    if (!(
      (action === 'list' && args.length === 1) ||
      (action === 'revoke' && args.length === 2) ||
      (action === 'grant' && args.length === 3) ||
      (action === 'set' && args.length === 4)
    )) {
      throw rejected('Use lan-account list, set NAME ROLE APPS, grant NAME APP, or revoke NAME');
    }
  }
  if (command === 'lan-device') {
    const [action, id] = args;
    if (!((action === 'list' && args.length === 1) || (action === 'remove' && stateId(id))))
      throw rejected('Use lan-device list, or remove ID');
  }
  if (command === 'web-ui') {
    const [action, , , floor, interval] = args;
    const simple = args.length === 1 && ['status', 'refresh', 'rollback', 'factory', 'disable'].includes(action ?? '');
    const configure =
      action === 'configure' &&
      args.length >= 4 &&
      /^[1-9]\d{0,15}$/.test(floor ?? '') &&
      /^(?:0|[1-9]\d{0,3})$/.test(interval ?? '0');
    if (!simple && !(action === 'import' && args.length === 2) && !configure) throw rejected(webUiHelp);
  }
  return command;
}

export function requireCommandAvailability(command: Command, args: string[], trial: boolean, shadow: boolean) {
  const policy: Policy = commandPolicies[command];
  if (trial && !policy.trial) throw rejected('Platform activation is being verified');
  if (shadow && (policy.shadow === 'deny' || (policy.shadow === 'hub' && args[0] !== 'hub'))) {
    throw rejected('The operation is unavailable in shadow mode.');
  }
}
