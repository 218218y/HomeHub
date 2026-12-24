import type { NativeShortcutDetail } from '../../../../packages/api-contracts';
import { ShortcutMarkPicker } from '../ShortcutMarks';
import type { ShortcutsModel } from './useShortcuts';

/** The nickname and icons of one shortcut, kept by the home and not by the robot. */
export function ShortcutNameForm({
  model,
  details,
  draft,
}: {
  model: ShortcutsModel;
  details: NativeShortcutDetail;
  draft: NonNullable<ShortcutsModel['aliasDraft']>;
}) {
  const { t, setAliasDraft, aliasBusy, aliasFailed, entryOf, saveAlias } = model;
  return (
    <form
      className="native-alias-form"
      onSubmit={event => {
        event.preventDefault();
        const { id, name } = details.shortcut;
        const text = draft.text.trim();
        if (text || draft.marks.length)
          void saveAlias(id, name, text || null, draft.marks, draft.expected).then(saved => {
            if (saved) setAliasDraft(undefined);
          });
      }}
    >
      <label>
        {t('nativeAlias')}
        <input
          autoFocus
          maxLength={40}
          dir="auto"
          value={draft.text}
          disabled={aliasBusy}
          onChange={event => setAliasDraft({ ...draft, text: event.target.value })}
        />
      </label>
      <ShortcutMarkPicker
        marks={draft.marks}
        disabled={aliasBusy}
        change={marks => setAliasDraft({ ...draft, marks })}
        t={t}
      />
      <div>
        <button
          type="submit"
          className="primary-button"
          disabled={aliasBusy || !(draft.text.trim() || draft.marks.length)}
        >
          {t('nativeAliasSave')}
        </button>
        {entryOf(details.shortcut) && (
          <button
            type="button"
            className="secondary-button"
            disabled={aliasBusy}
            onClick={() => {
              const { id, name } = details.shortcut;
              void saveAlias(id, name, null, [], draft.expected).then(saved => {
                if (saved) setAliasDraft(undefined);
              });
            }}
          >
            {t('nativeAliasRemove')}
          </button>
        )}
        <button
          type="button"
          className="secondary-button"
          disabled={aliasBusy}
          onClick={() => setAliasDraft(undefined)}
        >
          {t('cancelEdit')}
        </button>
      </div>
      <p className="info-copy">{t('nativeAliasHint')}</p>
      {aliasFailed && (
        <p role="alert" className="dialog-error">
          {t('nativeAliasFailed')}
        </p>
      )}
    </form>
  );
}
