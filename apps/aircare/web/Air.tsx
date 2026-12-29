// The air of one purifier as a picture: the scale of its fine particles, the particles themselves and the stream
// that the fan makes. Everything here follows a reported value.
import type { CSSProperties } from 'react';
import { airQuality, airQualityLabels, type AirQuality } from '../../../shared/ui/react/air-quality.mts';
import { num } from '../../../shared/ui/react/device-client.ts';
import type { Device } from './contracts.ts';

type Values = Device['values'];
export const qualityLabels = { unknown: 'ממתין למדידה', stale: 'מדידה אחרונה', ...airQualityLabels };
export type Quality = keyof typeof qualityLabels;

export function qualityOf({ pm25 }: Values, online: boolean): Quality {
  if (!num(pm25) || pm25 < 0) return 'unknown';
  return online ? airQuality(pm25) : 'stale';
}

/** Where each part of the scale ends, in µg/m³. Each part takes a third of the arc. */
export const limits = [0, 20, 55, 150] as const;
const bands: AirQuality[] = ['good', 'moderate', 'poor'];

/** The place of a reading on the arc, from 0 to 1. */
export function placeOf(pm25: number) {
  const band = pm25 <= limits[1] ? 0 : pm25 <= limits[2] ? 1 : 2;
  const [from, to] = [limits[band]!, limits[band + 1]!];
  return (band + Math.min(1, (pm25 - from) / (to - from))) / 3;
}

const sweep = 240;
const point = (part: number, radius: number) => {
  const angle = ((150 + part * sweep) * Math.PI) / 180;
  return [130 + radius * Math.cos(angle), 122 + radius * Math.sin(angle)].map(value => value.toFixed(2)).join(' ');
};
const arc = (from: number, to: number) => `M${point(from, 100)}A100 100 0 0 1 ${point(to, 100)}`;

export function AirGauge({ values: { pm25 }, quality }: { values: Values; quality: Quality }) {
  const known = num(pm25) && pm25 >= 0;
  const [x, y] = point(known ? placeOf(pm25) : 0, 100).split(' ');
  return (
    <div className="gauge">
      <svg viewBox="0 0 260 186" aria-hidden="true">
        {bands.map((band, index) => (
          <path
            key={band}
            className="gauge-segment"
            data-band={band}
            d={arc(index / 3 + (index ? 0.022 : 0), (index + 1) / 3 - (index < 2 ? 0.022 : 0))}
          />
        ))}
        {known && <circle className="gauge-mark" cx={x} cy={y} r="9.5" />}
      </svg>
      <div className="gauge-value">
        <span dir="ltr">PM2.5</span>
        <strong dir="ltr">{known ? pm25 : '—'}</strong>
        <span dir="ltr">µg/m³</span>
      </div>
      <div className="air-quality-label">{qualityLabels[quality]}</div>
    </div>
  );
}

const grains = Array.from({ length: 34 }, (_, index) => {
  const angle = index * 2.4;
  const reach = Math.sqrt((index + 1.5) / 35);
  return {
    '--x': `${(50 + 48 * reach * Math.cos(angle)).toFixed(1)}%`,
    '--y': `${(50 + 46 * reach * Math.sin(angle)).toFixed(1)}%`,
    '--size': `${3 + ((index * 5) % 4)}px`,
    '--late': `${-((index * 1.7) % 9).toFixed(1)}s`,
  } as CSSProperties;
});

/** More particles in the air are more grains in the picture, and a faster fan moves them faster. */
export function Stream({ values: { pm25, power, motorRpm }, online }: { values: Values; online: boolean }) {
  const count = num(pm25) && pm25 >= 0 ? Math.min(grains.length, 3 + Math.round(pm25 / 4)) : 0;
  const speed = num(motorRpm) ? Math.min(1, motorRpm / 2300) : 0.3;
  return (
    <div
      className="stream"
      aria-hidden="true"
      data-moving={online && power === true}
      style={{ '--turn': `${(9 - 6 * speed).toFixed(1)}s` } as CSSProperties}
    >
      <b />
      <b />
      <b />
      {grains.slice(0, count).map((style, index) => (
        <i key={index} style={style} />
      ))}
    </div>
  );
}

/** The purifier itself, with the colour of its reading on the round display. */
export const Purifier = () => (
  <svg className="purifier" viewBox="0 0 44 58" aria-hidden="true">
    <rect className="purifier-body" x="4" y="2" width="36" height="52" rx="7" />
    <path className="purifier-grid" d="M10 30h24M10 35h24M10 40h24M10 45h24" />
    <circle className="purifier-screen" cx="22" cy="16" r="7.5" />
    <circle className="purifier-light" cx="22" cy="16" r="3" />
    <path className="purifier-foot" d="M9 56h26" />
  </svg>
);
