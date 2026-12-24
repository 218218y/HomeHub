import type { ShortcutsModel } from './useShortcuts';

/** A run that is under way or whose end is unknown, and the button that stops it. */
export function UnresolvedRun({ model }: { model: ShortcutsModel }) {
  const { t, catalogue, writing, nativeWork, canStopShortcut, runShortcut, starting } = model;
  return (
    (catalogue?.startBlocked || nativeWork) &&
    !catalogue?.writePending && (
      <div className="native-save-confirm">
        {catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
        <button
          type="button"
          className="secondary-button"
          disabled={!canStopShortcut || writing || starting}
          onClick={() => void runShortcut('stop')}
        >
          {t(catalogue?.startBlocked ? 'nativeStopAndCheck' : 'stopNativeCleaning')}
        </button>
      </div>
    )
  );
}
