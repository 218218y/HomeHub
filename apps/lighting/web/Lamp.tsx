import type { CSSProperties } from 'react';
import type { LampState } from './contracts.ts';
import { lightStyle } from './light.ts';

/** The lamp with the light that it gives now, or that a profile would give. `room` also draws the light below it. */
export function Lamp({ light, small, room }: { light: LampState; small?: boolean; room?: boolean }) {
  return (
    <div className="lamp" data-small={small} style={lightStyle(light) as CSSProperties} aria-hidden="true">
      <i className="lamp-halo" />
      {room && <i className="lamp-beam" />}
      <span className="lamp-disc">
        <i className="lamp-lit" />
      </span>
    </div>
  );
}
