import { commandPolicies, isCommand, requireCommand, requireCommandAvailability } from './supervisor-policy.mts';
import type { Command, CommandGroup, GroupCommand } from './supervisor-policy.mts';
import type { Access } from './rpc.mts';
import { rejected } from './operation-coordinator.mts';

export type CommandHandler = (args: string[], mode: Access) => unknown;
export type CommandHandlers<G extends CommandGroup> = Record<GroupCommand<G>, CommandHandler>;

// The decoder owns the arity; a handler still gets a checked string instead of
// asserting away a possibly missing index under noUncheckedIndexedAccess.
export function argument(args: string[], index: number): string {
  const value = args[index];
  if (value === undefined) throw rejected('Invalid command arguments');
  return value;
}

export function createSupervisorDispatcher(
  handlers: Record<Command, CommandHandler>,
  availability: () => Promise<{ trial: boolean; shadow: boolean }>,
) {
  // The composition root is still JS. Check the complete wiring at startup,
  // not on the first request. No inherited or unregistered handler is callable.
  const commands = Object.keys(commandPolicies);
  if (
    Object.keys(handlers).length !== commands.length ||
    commands.some(
      command => !isCommand(command) || !Object.hasOwn(handlers, command) || typeof handlers[command] !== 'function',
    )
  ) {
    throw new Error('Invalid supervisor command wiring');
  }
  const registered = Object.freeze({ ...handlers });
  return async (name: string, args: string[], mode: Access) => {
    const command = requireCommand(name, args, mode);
    const state = await availability();
    requireCommandAvailability(command, args, state.trial, state.shadow);
    return registered[command](args, mode);
  };
}
