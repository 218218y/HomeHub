import type { CSSProperties, ReactNode } from 'react';
import type { Device } from './contracts.ts';

/** A Smart Plug is drawn as itself, and every other model as the switch on the wall that it is. */
const isPlug = (device: Device) => /plug/i.test(device.model);

export function DevicePicture({ device }: { device: Device }) {
  return isPlug(device) ? (
    <span className="picture plug" aria-hidden="true">
      <i className="ring" />
      <i className="outlet">
        <b />
        <b />
        <b />
      </i>
    </span>
  ) : (
    <span className="picture wall-switch" aria-hidden="true">
      <i className="ring" />
    </span>
  );
}

const marks = 45;
const turn = 270;
/** What a household circuit of 16 amperes carries. It is only the end of the drawing, never a limit of the device. */
const fullScale = 3680;

/** The power that is drawn now, as marks that light up around the picture. The words stand in the opening. */
export function PowerMeter({
  watts,
  children,
  reading,
}: {
  watts: number | null;
  children: ReactNode;
  reading: ReactNode;
}) {
  const lit = watts ? Math.max(1, Math.round(Math.min(1, watts / fullScale) * marks)) : 0;
  return (
    <div className="meter">
      <svg viewBox="0 0 240 240" aria-hidden="true">
        {Array.from({ length: marks }, (_, index) => (
          <line
            key={index}
            x1="120"
            x2="120"
            y1="5"
            y2={index % 11 ? 17 : 21}
            data-lit={index < lit}
            style={{ '--part': index / (marks - 1) } as CSSProperties}
            transform={`rotate(${(index / (marks - 1)) * turn - turn / 2} 120 120)`}
          />
        ))}
      </svg>
      {children}
      <div className="meter-reading">{reading}</div>
    </div>
  );
}
