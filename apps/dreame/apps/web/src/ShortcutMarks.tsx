import type { Mode, ShortcutMark } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { modeIcons } from './modeIcons';

const modes: Mode[] = ['sweep', 'mop', 'both', 'sweepThenMop'];
const counts = [1, 2, 3];
const name = (mark: ShortcutMark, t: (key: TextKey) => string) => `${t(mark.mode)} ×${mark.passes}`;

/** The icons a person chose for a shortcut, each with the number of passes. */
export function ShortcutMarks({ marks, t }: { marks: readonly ShortcutMark[]; t: (key: TextKey) => string }) {
  if (!marks.length) return null;
  return (
    <span className="shortcut-marks">
      {marks.map(mark => {
        const Icon = modeIcons[mark.mode];
        return (
          <span
            key={mark.mode}
            className="shortcut-mark"
            data-mode={mark.mode}
            role="img"
            aria-label={name(mark, t)}
            title={name(mark, t)}
          >
            <Icon size={14} aria-hidden="true" />
            <bdi dir="ltr">×{mark.passes}</bdi>
          </span>
        );
      })}
    </span>
  );
}

/** One row per cleaning mode; pressing the chosen count again removes the icon. */
export function ShortcutMarkPicker({
  marks,
  change,
  disabled,
  t,
}: {
  marks: readonly ShortcutMark[];
  change: (marks: ShortcutMark[]) => void;
  disabled: boolean;
  t: (key: TextKey) => string;
}) {
  const toggle = (mode: Mode, passes: number) =>
    change(
      modes.flatMap(each => {
        const current = marks.find(mark => mark.mode === each);
        if (each !== mode) return current ? [current] : [];
        return current?.passes === passes ? [] : [{ mode, passes }];
      }),
    );
  return (
    <fieldset className="shortcut-mark-picker" disabled={disabled}>
      <legend>{t('nativeMarks')}</legend>
      {modes.map(mode => {
        const Icon = modeIcons[mode];
        const chosen = marks.find(mark => mark.mode === mode)?.passes;
        return (
          <div key={mode} role="group" aria-label={t(mode)} data-chosen={chosen ? true : undefined}>
            <Icon size={16} aria-hidden="true" />
            <span>{t(mode)}</span>
            {counts.map(passes => (
              <button
                key={passes}
                type="button"
                aria-pressed={chosen === passes}
                aria-label={name({ mode, passes }, t)}
                onClick={() => toggle(mode, passes)}
              >
                <bdi dir="ltr">×{passes}</bdi>
              </button>
            ))}
          </div>
        );
      })}
    </fieldset>
  );
}
