// What a command looks like on its way to the engine. The page describes a coordinated cleaning
// by its choices; the engine stores the plan under the id of the command that asked for it.
import type { Command, PassPreset } from './index.ts';

type CoordinatedClean = Extract<Command, { kind: 'coordinatedClean' }>;
export type WireCommand =
  | Exclude<Command, CoordinatedClean>
  | (Omit<CoordinatedClean, 'plan'> & {
      plan: CoordinatedClean['plan'] & Pick<PassPreset, 'id' | 'name'> & { format: 3 };
    });

export function wireCommand(command: Command, id: string): WireCommand {
  return command.kind === 'coordinatedClean'
    ? { ...command, plan: { ...command.plan, format: 3, id, name: 'Cleaning plan' } }
    : command;
}
