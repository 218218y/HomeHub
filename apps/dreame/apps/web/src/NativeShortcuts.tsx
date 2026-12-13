import { useEffect, useState } from 'react';
import { ListOrdered, Play, RefreshCw } from 'lucide-react';
import type { Command, MapData, NativeShortcutDetail, NativeShortcutList, Receipt } from '../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';

export function NativeShortcuts({ device, map, canStart, run, t }: {
  device: string; map?: MapData; canStart: boolean;
  run: (command: Command) => Promise<Receipt | undefined>; t: (key: TextKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [receipt, setReceipt] = useState<TextKey>();
  const [dispatched, setDispatched] = useState(false);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setProblem(undefined);
    async function load() {
      try {
        const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setCatalogue(list);
        if (selection === undefined) return;
        if (!list.shortcuts.some(item => item.id === selection)) {
          setSelected(undefined);
          setSelection(undefined);
          return;
        }
        const details = await read(`${endpoint}/${selection}`, decodeNativeShortcut, 'GET', undefined, undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (details.shortcut.id !== selection) throw Error('shortcut identity changed');
        setSelected(details);
      } catch (error) {
        if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 && selection === undefined
          ? 'nativeUpdateBridge' : 'nativeReadFailed');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [open, endpoint, selection, refresh]);

  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  const permitted = !!details?.trialStart && mapMatches && details.shortcut.activity === 'idle'
    && !catalogue?.shortcuts.some(item => item.activity !== 'idle')
    && !loading && !problem && !dispatched && canStart;

  async function start() {
    if (!permitted || !details || !map?.revision || !window.confirm(t('nativeStartConfirm'))) return;
    setDispatched(true);
    setReceipt('nativeSending');
    try {
      const result = await run({ kind: 'startNativeShortcut', shortcutId: details.shortcut.id,
        revision: details.revision, mapId: map.id, mapRevision: map.revision });
      setReceipt(result?.status === 'verified' ? 'nativeRunning'
        : result?.status === 'accepted' ? 'nativeAccepted' : 'nativeUncertain');
    } catch { setReceipt('nativeUncertain'); }
  }

  function select(id: number) {
    if (selection === id) return;
    setSelected(undefined);
    setSelection(id);
  }

  return <section className="control-group">
    <button type="button" className="secondary-button" onClick={() => setOpen(true)}>
      <ListOrdered size={16} aria-hidden="true"/>{t('nativeTitle')}
    </button>
    {open && <Modal title={t('nativeTitle')} closeLabel={t('close')} close={() => setOpen(false)} className="native-shortcuts-modal">
      <div className="native-shortcuts-toolbar">
        <p className="info-copy">{t('nativeEditInApp')}</p>
        <button type="button" className="secondary-button" disabled={loading} onClick={() => setRefresh(value => value + 1)}>
          <RefreshCw size={15} aria-hidden="true"/>{t('nativeRefresh')}
        </button>
      </div>
      {loading && <p role="status">{t('loading')}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && <p role="status">{t('nativeEmpty')}</p>}
      {!!catalogue?.shortcuts.length && <ul className="native-shortcut-list">
        {catalogue.shortcuts.map(item => <li key={item.id}>
          <button type="button" className="secondary-button" aria-pressed={selection === item.id} onClick={() => select(item.id)}>
            <strong dir="auto">{item.name}</strong>
            {item.activity === 'running' && <small>{t('nativeRunning')}</small>}
          </button>
        </li>)}
      </ul>}
      {details && <section className="native-shortcut-detail" aria-label={details.shortcut.name}>
        <h3 dir="auto">{details.shortcut.name}</h3>
        <p className="info-copy">{details.mapId ? `${t('map')} · ${mapMatches ? map?.name : details.mapId}` : t('nativeMapUnknown')}</p>
        {details.tasks ? <ol className="native-shortcut-stages">
          {details.tasks.map((stage, index) => <li key={index}>
            <h4>{t('nativeStage')} {index + 1}</h4>
            <ul>{stage.map(task => {
              const room = mapMatches ? map?.rooms.find(room => room.id === task.roomId) : undefined;
              const options = [t(task.mode), `×${task.passes}`,
                task.mode === 'sweep' && `${t('suction')} · ${t(task.suction)}`,
                task.wetness != null && `${t('wetness')} · ${task.wetness}`, task.route && t(task.route)].filter(Boolean);
              return <li key={task.roomId}>
                <strong dir="auto">{room ? localizedRoom(room, false, t) : `#${task.roomId}`}</strong>
                <span>{options.join(' · ')}</span>
              </li>;
            })}</ul>
          </li>)}
        </ol> : <p role="status">{t('nativeUnknownTasks')}</p>}
        {details.trialStart ? <>
          {!mapMatches && <p role="status">{t('nativeActiveMap')}</p>}
          <button type="button" className="primary-button" disabled={!permitted} onClick={() => void start()}>
            <Play size={16} aria-hidden="true"/>{t('nativeStartTrial')}
          </button>
        </> : <p role="status" className="info-copy">{t('nativeAwaitTrial')}</p>}
      </section>}
      {receipt && <p role="status">{t(receipt)}</p>}
    </Modal>}
  </section>;
}
