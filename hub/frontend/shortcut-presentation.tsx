import type { ReactNode } from 'react';
import { AppArtwork } from './home-grid.tsx';

export function ShortcutHeading({ name, online, status }: { name: string; online: boolean; status: string }) {
  return (
    <div className="native-shortcut-heading">
      <h3 dir="auto">{name}</h3>
      <span className="shortcut-status" role="status" data-online={online}>
        {status}
      </span>
    </div>
  );
}

export function ShortcutReading({
  art,
  label,
  value,
  unit,
  children,
}: {
  art: string;
  label: string;
  value: string | number;
  unit?: string;
  children?: ReactNode;
}) {
  return (
    <div className="shortcut-reading">
      <div className="shortcut-illustration">
        <AppArtwork art={art} />
      </div>
      <div className="shortcut-reading-copy">
        <span className="shortcut-reading-label">{label}</span>
        <div className="shortcut-reading-value" dir={unit ? 'ltr' : 'auto'}>
          <bdi>{value}</bdi>
          {unit && <bdi className="shortcut-reading-unit">{unit}</bdi>}
        </div>
        {children}
      </div>
    </div>
  );
}
