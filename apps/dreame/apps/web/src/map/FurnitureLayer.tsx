import type { MapData } from '../../../../packages/api-contracts';

type Items = NonNullable<MapData['furnitureItems']>;

// Top-down symbols in a 100 × 100 viewBox. The device supplies the proportions.
function Bed({ double }: { double: boolean }) {
  return (
    <>
      <rect x="2" y="2" width="96" height="96" rx="8" fill="#edf2f5" />
      <path d="M3 10V6Q3 2 8 2H92Q97 2 97 6V10Z" fill="#aa9380" />
      <rect x={double ? 10 : 17} y="14" width={double ? 37 : 66} height="18" rx="5" />
      {double && <rect x="53" y="14" width="37" height="18" rx="5" />}
      <path d="M3 36H97V90Q97 97 90 97H10Q3 97 3 90Z" fill="#adccc8" />
      <path d="M4 45H96M4 87H96" fill="none" />
    </>
  );
}

function Sofa({ seats }: { seats: number }) {
  return (
    <>
      <rect x="4" y="6" width="92" height="88" rx="15" fill="#cebba8" />
      {Array.from({ length: seats }, (_, i) => (
        <rect key={i} x={16 + i * (68 / seats)} y="26" width={68 / seats} height="62" rx="6" />
      ))}
      <rect x="2" y="21" width="14" height="70" rx="6" fill="#e2d5c8" />
      <rect x="84" y="21" width="14" height="70" rx="6" fill="#e2d5c8" />
    </>
  );
}

export function SymbolFor({ kind }: { kind: number }) {
  switch (kind) {
    case 1:
    case 2:
      return <Bed double={kind === 2} />;
    case 3:
    case 4:
    case 5:
      return <Sofa seats={kind - 2} />;
    case 6:
      return (
        <>
          {[16, 60].map(x => (
            <g key={x}>
              <rect x={x} y="2" width="24" height="23" rx="6" />
              <rect x={x} y="75" width="24" height="23" rx="6" />
            </g>
          ))}
          <rect x="2" y="18" width="96" height="64" rx="11" fill="#dfc4a3" />
          <path d="M12 27H88M12 72H88" fill="none" stroke="#f9efdf" />
        </>
      );
    case 7:
      return (
        <>
          <rect x="3" y="4" width="94" height="92" rx="10" fill="#dfc4a3" />
          <path d="M5 73H95M39 84H61" fill="none" />
          <circle cx="50" cy="38" r="22" />
        </>
      );
    case 8:
      return <ellipse cx="50" cy="50" rx="47" ry="47" fill="#dfc4a3" />;
    case 9:
      return (
        <g stroke="#526e79" fill="#f9fcff" data-symbol="toilet">
          <path d="M19 20H81L86 53C92 83 72 98 50 98S8 83 14 53Z" fill="#c2d5df" />
          <rect x="6" y="2" width="88" height="23" rx="7" />
          <rect x="43" y="10" width="14" height="6" rx="3" fill="#97b4c4" />
          <path d="M22 31Q50 25 78 31C97 70 78 94 50 94S3 70 22 31Z" />
          <ellipse cx="50" cy="59" rx="23" ry="25" fill="#b7dcea" />
          <path d="M35 59Q35 43 50 42" stroke="white" fill="none" />
        </g>
      );
    case 18:
      return (
        <>
          <rect x="2" y="8" width="96" height="85" rx="8" fill="#e1cab0" />
          <rect x="11" y="22" width="78" height="21" rx="4" fill="#5b6872" />
          <path d="M3 71H97M35 71V93M65 71V93M43 54H57" />
        </>
      );
    case 22:
      return (
        <path
          fill="#8cb49a"
          d="M50 50Q-20 42 14 10Q54 2 50 50Q48 0 84 12Q105 45 50 50Q110 53 86 90Q48 98 50 50Q44 100 12 86Q-13 52 50 50"
        />
      );
    default:
      // No reliable type description: mark the position without inventing a footprint.
      return <path d="M50 8 90 30V72L50 94 10 72V30ZM10 30 50 52 90 30M50 52V94" />;
  }
}

export function FurnitureLayer({ items }: { items: Items }) {
  return (
    <g className="map-furniture" aria-hidden="true" pointerEvents="none">
      {items.map(({ kind, center: [x, y], width, height, angle }, index) => {
        // Dreame sends dimensions along the floor axes, including the quarter turn.
        // Restore the symbol's own axes before turning it once in the SVG coordinate system.
        const sideways = Math.abs(angle % 180) === 90;
        const [w, h] = sideways ? [height, width] : [width, height];
        return (
          <g key={index} data-furniture={kind} transform={`translate(${x} ${y}) scale(1 -1) rotate(${angle})`}>
            <svg x={-w / 2} y={-h / 2} width={w} height={h} viewBox="0 0 100 100" preserveAspectRatio="none">
              <SymbolFor kind={kind} />
            </svg>
          </g>
        );
      })}
    </g>
  );
}
