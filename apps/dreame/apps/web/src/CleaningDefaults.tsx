import { useEffect, useRef, useState } from 'react';
import type { Mode } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import type { PassCount } from './cleaningPassPlan';

const modes = ['sweep', 'mop', 'both', 'sweepThenMop'] as const;
const counts = [1, 2, 3] as const;
type Defaults = {
  mode: Mode | null;
  passes: PassCount;
  sweepPasses: PassCount;
  mopPasses: PassCount;
  separate: boolean;
};
type View = { value: Defaults | null; revision: number; editId: string | null; shared: boolean; conflict: boolean };
const initial: Defaults = { mode: null, passes: 1, sweepPasses: 1, mopPasses: 2, separate: false };

function decode(input: unknown): View {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid cleaning defaults');
  const view = input as View;
  if (
    !Number.isSafeInteger(view.revision) ||
    view.revision < 0 ||
    (view.editId !== null && typeof view.editId !== 'string') ||
    typeof view.shared !== 'boolean' ||
    typeof view.conflict !== 'boolean' ||
    (view.value !== null &&
      (!view.value ||
        (view.value.mode !== null && !modes.includes(view.value.mode)) ||
        !counts.includes(view.value.passes) ||
        !counts.includes(view.value.sweepPasses) ||
        !counts.includes(view.value.mopPasses) ||
        typeof view.value.separate !== 'boolean'))
  )
    throw new Error('Invalid cleaning defaults');
  return view;
}

export function useCleaningDefaults(device: string | undefined, csrf?: string) {
  const endpoint = device && `/devices/${encodeURIComponent(device)}/cleaning-defaults`;
  const [result, setResult] = useState<{ endpoint: string; view: View }>();
  const [error, setError] = useState<{ endpoint: string; key: TextKey }>();
  const [refresh, refreshAgain] = useState(0);
  const writeVersion = useRef(0);
  useEffect(() => {
    if (!endpoint) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll(path: string) {
      const version = writeVersion.current;
      try {
        const view = await read(path, decode, 'GET', undefined, undefined, abort.signal);
        if (!abort.signal.aborted && version === writeVersion.current && version % 2 === 0) {
          setResult({ endpoint: path, view });
          setError(current => (current?.key === 'cleaningDefaultsUnavailable' ? undefined : current));
        }
      } catch {
        if (!abort.signal.aborted && version === writeVersion.current && version % 2 === 0) {
          setError(current =>
            current?.key === 'cleaningDefaultsConflict'
              ? current
              : { endpoint: path, key: 'cleaningDefaultsUnavailable' },
          );
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void poll(path), 5000);
    }
    void poll(endpoint);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [endpoint, refresh]);
  const current = endpoint && result?.endpoint === endpoint ? result.view : undefined;
  async function save(value: Defaults, expected: View) {
    if (!endpoint || !csrf || writeVersion.current % 2 !== 0) return false;
    writeVersion.current++;
    setError(undefined);
    try {
      setResult({
        endpoint,
        view: await read(
          endpoint,
          decode,
          'POST',
          { value, revision: expected.revision, editId: expected.editId },
          csrf,
        ),
      });
      return true;
    } catch (reason) {
      setError({
        endpoint,
        key:
          reason instanceof ApiError && reason.status === 409
            ? 'cleaningDefaultsConflict'
            : 'cleaningDefaultsUnavailable',
      });
      return false;
    } finally {
      writeVersion.current++;
      refreshAgain(n => n + 1);
    }
  }
  return { current, save, error: error?.endpoint === endpoint ? error?.key : undefined };
}

export function CleaningDefaults({
  model,
  supported,
  disabled,
  t,
}: {
  model: ReturnType<typeof useCleaningDefaults>;
  supported: readonly Mode[];
  disabled: boolean;
  t: (key: TextKey) => string;
}) {
  const { current, error, save } = model;
  const [draft, setDraft] = useState<{ expected: View; value: Defaults }>();
  const [busy, setBusy] = useState(false);
  const value = draft?.value ?? current?.value ?? initial;
  const editable = Boolean(current && !disabled && !busy);
  function edit(patch: Partial<Defaults>) {
    if (current) setDraft({ expected: draft?.expected ?? current, value: { ...value, ...patch } });
  }
  return (
    <form
      className="control-group"
      onSubmit={async event => {
        event.preventDefault();
        if (!editable || !draft) return;
        setBusy(true);
        try {
          if (await save(draft.value, draft.expected)) setDraft(undefined);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>{t('cleaningDefaults')}</h3>
      <p className="info-copy" role="status">
        {t(
          error ??
            (!current
              ? 'loading'
              : current.conflict
                ? 'cleaningDefaultsConflict'
                : current.editId && current.shared
                  ? 'cleaningDefaultsPending'
                  : current.shared
                    ? 'cleaningDefaultsShared'
                    : 'cleaningDefaultsLocal'),
        )}
      </p>
      <label className="device-picker">
        <span>{t('mode')}</span>
        <select
          disabled={!editable}
          value={value.mode ?? ''}
          onChange={event => {
            const mode = modes.find(mode => mode === event.target.value) ?? null;
            edit({ mode, separate: mode === 'sweepThenMop' && value.separate });
          }}
        >
          <option value="">{t('cleaningDefaultsCurrentMode')}</option>
          {value.mode && !supported.includes(value.mode) && (
            <option value={value.mode} disabled>
              {t(value.mode)}
            </option>
          )}
          {supported.map(mode => (
            <option key={mode} value={mode}>
              {t(mode)}
            </option>
          ))}
        </select>
      </label>
      {(
        [
          ['passes', 'passes'],
          ['sweepPasses', 'sweep'],
          ['mopPasses', 'mop'],
        ] as const
      ).map(([field, label]) => (
        <label className="device-picker" key={field}>
          <span>{t(label)}</span>
          <select
            disabled={!editable}
            value={value[field]}
            onChange={event => {
              const count = counts.find(n => String(n) === event.target.value);
              if (count) edit({ [field]: count });
            }}
          >
            {counts.map(count => (
              <option value={count} key={count}>
                ×{count}
              </option>
            ))}
          </select>
        </label>
      ))}
      <label>
        <input
          type="checkbox"
          disabled={!editable || value.mode !== 'sweepThenMop'}
          checked={value.separate}
          onChange={event => edit({ separate: event.target.checked })}
        />{' '}
        {t('cleaningDefaultsSeparate')}
      </label>
      <div className="station-actions">
        <button className="secondary-button" type="submit" disabled={!editable || !draft}>
          {t('cleaningDefaultsSave')}
        </button>
        {draft && (
          <button className="secondary-button" type="button" disabled={busy} onClick={() => setDraft(undefined)}>
            {t('cancelEdit')}
          </button>
        )}
      </div>
    </form>
  );
}
