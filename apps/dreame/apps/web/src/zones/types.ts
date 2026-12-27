import type { Command, MapData, Receipt, SavedLivingKitchen, Snapshot } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';

export type PlanZonesProps = {
  device: string;
  floor: string;
  map?: MapData;
  csrf: string;
  t: (key: TextKey) => string;
  open: boolean;
  setOpen: (isOpen: boolean) => void;
  mapReady: boolean;
  readOnly?: boolean;
  snapshot: Snapshot;
  canStart: boolean;
  canStop: boolean;
  canHold: boolean;
  // The pads are drying and an approved change may stop that first.
  canYield: boolean;
  run: (command: Command) => Promise<Receipt | undefined>;
  cancel: () => Promise<unknown>;
  canChooseArea: boolean;
  selectedArea?: SavedLivingKitchen;
  chooseArea: (entry?: SavedLivingKitchen) => void;
  verifyShortcutStop?: (run: string) => Promise<void>;
};
