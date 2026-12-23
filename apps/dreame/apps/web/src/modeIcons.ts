import { Droplet, ListOrdered, Waves, Wind } from 'lucide-react';
import type { Mode } from '../../../packages/api-contracts';

/** The icon of each cleaning mode, the same on the mode buttons and on shortcut marks. */
export const modeIcons: Record<Mode, typeof Wind> = {
  sweep: Wind,
  mop: Droplet,
  both: Waves,
  sweepThenMop: ListOrdered,
};
