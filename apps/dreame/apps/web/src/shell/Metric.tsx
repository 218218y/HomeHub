import type { ReactNode } from 'react';

export function Metric(props: { label: string; value?: string | number; unit?: string; icon: ReactNode }) {
  const { label, value, unit, icon } = props;
  return (
    <div className="metric">
      <span className="metric-icon">{icon}</span>
      <div>
        <span>{label}</span>
        <div className="metric-value">
          <b dir="ltr">{value ?? '—'}</b>
          {unit && value != null && <small>{unit}</small>}
        </div>
      </div>
    </div>
  );
}
