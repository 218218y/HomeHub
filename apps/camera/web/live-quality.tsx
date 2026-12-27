import { usePopoverMenu } from './popover-menu.tsx';

const labels = { auto: 'Auto', high: 'High', low: 'Low' };
export type Profile = keyof typeof labels;
export type Quality = {
  dimensions?: string;
  available?: boolean;
  original?: boolean | undefined;
  requested?: 'low' | 'high' | undefined;
  pending?: boolean | undefined;
  applying?: boolean;
  failed?: boolean;
  /** Another command is on its way, or there is no picture yet: the button stays, and nothing can be chosen. */
  waiting?: boolean;
};

/** Under the button, or above it when there is no room. */
function besideQuality(button: DOMRect, menu: { width: number; height: number }) {
  const below = button.bottom + 6,
    above = button.top - menu.height - 6;
  return {
    left: button.right - menu.width,
    top: below + menu.height <= innerHeight - 8 || above < 8 ? below : above,
  };
}

export function LiveQualityControls({
  quality,
  value,
  choose,
}: {
  quality: Quality;
  value: Profile;
  choose: (value: Profile) => void;
}) {
  const { dimensions, available = false, original, requested, pending, applying, failed, waiting = false } = quality;
  const { id, trigger, menu, expanded, close } = usePopoverMenu(besideQuality, available);
  const descriptions = { auto: 'אוטומטית', high: original ? 'איכות מקורית' : 'איכות גבוהה', low: 'חסכונית' };
  const message = applying
    ? 'שולח שינוי איכות למצלמה…'
    : failed
      ? 'השינוי לא אושר. ניתן לבחור שוב; השידור נשאר פתוח'
      : pending
        ? 'ממתין להחלת הבחירה'
        : requested
          ? 'התבקשה בחיבור הנוכחי: ' + descriptions[requested]
          : 'הבחירה תוחל בחיבור הבא';

  return (
    <>
      <button
        ref={trigger}
        className="tile-quality-choice"
        type="button"
        aria-label={'איכות וידאו: ' + descriptions[value]}
        aria-expanded={expanded}
        aria-controls={id}
        popoverTarget={id}
        hidden={!available}
      >
        {labels[value]}
      </button>
      <output
        className="tile-resolution"
        dir="ltr"
        aria-label="רזולוציית הווידאו המדווחת"
        hidden={available || !dimensions}
      >
        {dimensions}
      </output>
      <div ref={menu} id={id} className="tile-quality-menu" popover="auto" role="group" aria-label="בחירת איכות וידאו">
        <strong>איכות וידאו</strong>
        {(['auto', 'high', 'low'] as const).map(profile => (
          <button
            key={profile}
            type="button"
            value={profile}
            aria-pressed={profile === value}
            disabled={waiting}
            onClick={() => {
              if (!available) return;
              close();
              choose(profile);
            }}
          >
            <span className="quality-label">{descriptions[profile]}</span>
            <span className="quality-code" dir="ltr">
              {labels[profile]}
            </span>
          </button>
        ))}
        <div className="quality-details">
          <span hidden={!dimensions}>
            רזולוציה בפועל{' '}
            <output className="tile-quality-resolution" dir="ltr">
              {dimensions}
            </output>
          </span>
          <small className="tile-quality-connection">{message}</small>
        </div>
      </div>
    </>
  );
}
