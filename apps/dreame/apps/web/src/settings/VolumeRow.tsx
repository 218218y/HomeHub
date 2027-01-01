import { Hint } from '../../../../../../shared/ui/react/Hint';
import { useEffect, useState } from 'react';
import { Volume2 } from 'lucide-react';
import type { RowProps } from './types';

/** The volume that is shown, and the one that was chosen and not yet saved. */
export function useVolumeDraft(saved: number | null | undefined) {
  const [draft, setDraft] = useState<number>();
  useEffect(() => {
    if (draft != null && draft === saved) setDraft(undefined);
  }, [draft, saved]);
  return { draft, setDraft, volume: draft ?? saved, dirty: draft != null && draft !== saved };
}

export function VolumeRow({
  volume,
  draft,
  dirty,
  setDraft,
  disabled,
  t,
  save,
}: Omit<ReturnType<typeof useVolumeDraft>, 'volume'> & { volume: number } & RowProps) {
  return (
    <Hint as="div" text={t('volumeHelp')}>
      {description => (
        <div className="robot-setting-row volume-row">
          <span className="small-icon">
            <Volume2 size={17} />
          </span>
          <label htmlFor="robot-volume">
            <strong>{t('volume')}</strong>
            <small>{t('volumeHint')}</small>
          </label>
          <div className="volume-controls">
            <input
              {...description}
              id="robot-volume"
              type="range"
              min="0"
              max="100"
              step="1"
              value={volume}
              dir="ltr"
              disabled={disabled}
              onChange={event => setDraft(Number(event.target.value))}
            />
            <output htmlFor="robot-volume" dir="ltr">
              {volume}%
            </output>
            <button
              type="button"
              className="secondary-button"
              disabled={disabled || !dirty}
              onClick={() => {
                if (dirty && draft != null) void save({ kind: 'volume', value: draft });
              }}
            >
              {t('saveSetting')}
            </button>
          </div>
        </div>
      )}
    </Hint>
  );
}
