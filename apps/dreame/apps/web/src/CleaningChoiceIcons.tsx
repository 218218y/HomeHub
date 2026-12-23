import { Fan, Gauge, Moon, Wind } from 'lucide-react';
import type { Level, Route } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

const suctionIcons = { quiet: Moon, standard: Wind, strong: Fan, turbo: Gauge, max: Gauge };
const suctionLabels: Record<Level, TextKey> = {
  quiet: 'quiet',
  standard: 'standard',
  strong: 'suctionTurbo',
  turbo: 'max',
  max: 'max',
};

const routePaths: Record<Route, string> = {
  quick: 'M4 6h17q3 0 3 3t-3 3H4 M4 23h20',
  standard: 'M4 6h17q3 0 3 3t-3 3H7q-3 0-3 3t3 3h17',
  intensive: 'M4 5h17q3 0 3 2.5T21 10H7q-3 0-3 2.5T7 15h14q3 0 3 2.5T21 20H4',
  slow: 'M4 4h18a2 2 0 0 1 0 4H6a2 2 0 0 0 0 4h16a2 2 0 0 1 0 4H6a2 2 0 0 0 0 4h18',
};
export function suctionLabel(level: Level, levels: readonly Level[]): TextKey {
  if (levels.includes('max')) {
    if (level === 'turbo') return 'suctionTurbo';
    if (level === 'strong') return 'strong';
  }
  return suctionLabels[level];
}

export function SuctionIcon({ value, size = 18 }: { value: Level; size?: number }) {
  const Icon = suctionIcons[value];
  return <Icon size={size} aria-hidden="true" />;
}

export function RouteIcon({ value, size = 28 }: { value: Route; size?: number }) {
  return (
    <svg viewBox="0 0 28 24" width={size} height={(size * 24) / 28} aria-hidden="true">
      <path d={routePaths[value]} />
    </svg>
  );
}
