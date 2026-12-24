import type { Command, MapData, Receipt, Snapshot } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';

export type NativeShortcutsProps = {
  device: string;
  map?: MapData;
  mapReady: boolean;
  csrf?: string;
  canStart: boolean;
  canStop: boolean;
  // The robot can take a start while a temporary zone is held on the map.
  canStartHeld: boolean;
  // The pads are drying and an approved start may stop that first.
  canYield: boolean;
  snapshot: Snapshot;
  coordinationFresh: boolean;
  run: (
    command: Command,
    held?: { request: string; refused: (reason?: TextKey) => void },
  ) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
};
