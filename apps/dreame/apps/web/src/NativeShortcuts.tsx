import { useCallback, useEffect, useRef, useState } from 'react';
import { ListOrdered, Play, RefreshCw } from 'lucide-react';
import type { Command, MapData, NativeShortcutDetail, NativeShortcutList, Receipt } from '../../../packages/api-contracts';
import { decodeNativeShortcut, decodeNativeShortcuts } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { localizedRoom } from './MapView';
import { Modal } from './Modal';
import { nativeShortcutObservationMatches, nativeShortcutStartCommand } from './nativeShortcutObservation';

export function NativeShortcuts({ device, map, canStart, run, t }: {
  device: string; map?: MapData; canStart: boolean;
  run: (command: Command) => Promise<Receipt | undefined>; t: (key: TextKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<number>();
  const [catalogue, setCatalogue] = useState<NativeShortcutList>();
  const [selected, setSelected] = useState<NativeShortcutDetail>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [receipt, setReceipt] = useState<TextKey>();
  const dispatched = useRef(false);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const endpoint = `/devices/${encodeURIComponent(device)}/native-shortcuts`;

  useEffect(() => () => { activeRead.current?.abort(); }, [endpoint]);

  // Invalidate admission in the event handler, before a React effect or a
  // previous response can publish a stale detail. Only the current read can
  // commit; closing the dialog also cancels its reads.
  const refresh = useCallback(async (id: number | undefined) => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    setLoading(true);
    setProblem(undefined);
    try {
      const list = await read(endpoint, decodeNativeShortcuts, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return;
      setCatalogue(list);
      if (id === undefined) return;
      if (!list.shortcuts.some(item => item.id === id)) {
        setSelected(undefined);
        setSelection(undefined);
        return;
      }
      const details = await read(`${endpoint}/${id}`, decodeNativeShortcut, 'GET', undefined, undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (!nativeShortcutObservationMatches(list, details, id)) throw Error('shortcut observation changed');
      setSelected(details);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof ApiError && error.status === 404 && id === undefined
        ? 'nativeUpdateBridge' : 'nativeReadFailed');
    } finally {
      if (activeRead.current === controller) {
        activeRead.current = undefined;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [endpoint]);

  // Returning from another browser tab must not leave a previously reviewed
  // shortcut actionable on an old observation. No periodic polling or writes.
  useEffect(() => {
    if (!open) return;
    const visibility = () => {
      if (document.hidden) {
        activeRead.current?.abort();
        activeRead.current = undefined;
        setLoading(true);
      } else if (!activeRead.current) {
        void refresh(selection);
      }
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [open, selection, refresh]);

  const details = selected?.shortcut.id === selection ? selected : undefined;
  const mapMatches = Boolean(map?.revision && map.id === details?.mapId);
  const command = nativeShortcutStartCommand(catalogue, details, selection, map);
  const permitted = !!command && !loading && !problem && !receipt && canStart;

  async function start() {
    if (!permitted || !command || document.hidden || activeRead.current || dispatched.current || !window.confirm(t('nativeStartConfirm'))) return;
    dispatched.current = true;
    setReceipt('nativeSending');
    try {
      const result = await run(command);
      setReceipt(result?.status === 'verified' ? 'nativeStartObserved'
        : result?.status === 'accepted' ? 'nativeAccepted' : 'nativeUncertain');
    } catch { setReceipt('nativeUncertain'); }
  }

  function select(id: number) {
    if (selection === id || activeRead.current) return;
    setSelected(undefined);
    setSelection(id);
    void refresh(id);
  }

  function close() {
    activeRead.current?.abort();
    activeRead.current = undefined;
    setOpen(false);
    setLoading(false);
  }

  return <section className="control-group">
    <button type="button" className="secondary-button" onClick={() => { setOpen(true); void refresh(selection); }}>
      <ListOrdered size={16} aria-hidden="true"/>{t('nativeTitle')}
    </button>
    {open && <Modal title={t('nativeTitle')} closeLabel={t('close')} close={close} className="native-shortcuts-modal">
      <div className="native-shortcuts-toolbar">
        <p className="info-copy">{t('nativeEditInApp')}</p>
        <button type="button" className="secondary-button" disabled={loading} onClick={() => void refresh(selection)}>
          <RefreshCw size={15} aria-hidden="true"/>{t('nativeRefresh')}
        </button>
      </div>
      {loading && <p role="status">{t('loading')}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
      {!loading && !problem && catalogue?.startBlocked && <p role="status">{t('nativeStartBlocked')}</p>}
      {catalogue?.status === 'unsupported' && <p role="status">{t('nativeUnavailable')}</p>}
      {catalogue?.status === 'online' && catalogue.shortcuts.length === 0 && <p role="status">{t('nativeEmpty')}</p>}
      {!!catalogue?.shortcuts.length && <ul className="native-shortcut-list">
        {catalogue.shortcuts.map(item => <li key={item.id}>
          <button type="button" className="secondary-button" aria-pressed={selection === item.id} disabled={loading} onClick={() => select(item.id)}>
            <strong dir="auto">{item.name}</strong>
            {item.activity === 'running' && <small>{t('nativeRunning')}</small>}
          </button>
        </li>)}
      </ul>}
      {details && <section className="native-shortcut-detail" aria-label={details.shortcut.name} aria-busy={loading}>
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
