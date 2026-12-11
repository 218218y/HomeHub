import { useEffect, useState } from 'react';
import type { Bounds, LivingKitchenPreview, MapData, SavedLivingKitchen } from '../../../packages/api-contracts';
import { livingKitchenRooms } from '../../../packages/api-contracts';
import { decodeLivingKitchenPreview, decodeSavedLivingKitchen } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { livingKitchenCalibration } from './livingKitchenPlan';
import { localizedRoom, MapView } from './MapView';
import { Modal } from './Modal';

export function PlanCalibration({ device, map, csrf, t, close }: {
  device: string; map: MapData; csrf: string; t: (key: TextKey) => string; close: () => void;
}) {
  const endpoint = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(map.id)}/living-kitchen`;
  const [saved, setSaved] = useState<SavedLivingKitchen | null>();
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('');
  const [passes, setPasses] = useState<1 | 2>(1);
  const [drawing, setDrawing] = useState(false);
  const [preview, setPreview] = useState<LivingKitchenPreview>();
  const [stage, setStage] = useState<'sweep' | 'mop'>('sweep');
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<TextKey>();
  const [problem, setProblem] = useState<TextKey>();
  const draft = livingKitchenCalibration(map, bounds, margin === '' ? NaN : Number(margin), passes);
  const rooms = livingKitchenRooms.map(id => map.rooms.find(room => room.id === id));
  const hasRooms = rooms.every(Boolean);
  const locked = busy || saved === undefined;
  const requiredZones = preview && Math.max(preview.sweep.minimumZones, preview.mop.minimumZones);

  useEffect(() => {
    const controller = new AbortController();
    read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setSaved(value);
      if (value && value.calibration.revision === map.revision) {
        setBounds(value.calibration.tableExclusion);
        setMargin(String(value.calibration.marginMm));
        setPasses(value.calibration.mopPasses);
        setNotice('planSaved');
      } else if (value) {
        setNotice('planMapChanged');
      }
    }).catch(() => {
      if (!controller.signal.aborted) setProblem('planLoadFailed');
    });
    return () => controller.abort();
  }, [endpoint, map.revision]);

  function resetReview() {
    setReviewed(false);
    setPreview(undefined);
    setNotice(undefined);
    setProblem(undefined);
  }

  async function submit(action: 'preview' | 'save') {
    if (!draft || locked || drawing || action === 'save' && (!preview || !reviewed)) return;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', {
        action,
        calibration: draft,
        ...(action === 'save' && { previous: saved?.id ?? null }),
      }, csrf);
      setPreview(result.preview);
      if (action === 'save' && result.saved) {
        setSaved(result.saved);
        setNotice('planSaved');
      }
      setReviewed(false);
    } catch (error) {
      setPreview(undefined);
      setReviewed(false);
      setProblem(error instanceof ApiError && error.status === 422 ? 'planInvalidTable'
        : error instanceof ApiError && error.status === 409 ? 'planConflict' : 'planLoadFailed');
    } finally {
      setBusy(false);
    }
  }

  return <Modal title={t('planTitle')} closeLabel={t('close')} close={close} className="plan-calibration">
    {!hasRooms ? <p role="status">{t('planRoomsMissing')}</p> :
    <form onSubmit={event => { event.preventDefault(); void submit('preview'); }}>
      <div className="plan-actions">
        {rooms.map((room, index) => room && <p key={room.id}>
          {t(index === 0 ? 'living' : 'kitchen')} · {localizedRoom(room, false, t)} ({room.id})
        </p>)}
      </div>
      <div className="plan-fields">
        <label>{t('planMopPasses')}
          <select disabled={locked} value={passes} onChange={event => {
            setPasses(event.target.value === '2' ? 2 : 1); resetReview();
          }}>
            <option value="1">{t('planMopOnce')}</option>
            <option value="2">{t('planMopTwice')}</option>
          </select>
        </label>
        <label>{t('planMargin')}
          <input type="number" required min={0} max={65535} step={1} value={margin} disabled={locked}
            onChange={event => { setMargin(event.target.value); resetReview(); }}/>
        </label>
      </div>
      <div className="plan-actions">
        <button type="button" className="secondary-button" disabled={locked} aria-pressed={drawing}
          onClick={() => setDrawing(!drawing)}>{t('planDraw')}</button>
        {bounds && <button type="button" className="secondary-button" disabled={locked}
          onClick={() => { setBounds(undefined); resetReview(); }}>{t('planClear')}</button>}
        <button type="submit" className="primary-button" disabled={!draft || locked || drawing}>{t('planPreview')}</button>
      </div>
      {drawing && <p role="status">{t('planDrawHint')}</p>}
      <MapView map={map} deviceId={`plan-${device}`} demo={false} scope={drawing ? 'zone' : 'all'}
        rooms={[...livingKitchenRooms]} toggleRoom={() => undefined} maps={[]} mapId={map.id} setMapId={() => undefined}
        addZone={locked ? undefined : area => { setBounds(area); setDrawing(false); resetReview(); }}
        canEdit={false} canSave={false} saveEdit={async () => undefined} t={t}
        planArea={{ exclusion: preview?.exclusion ?? bounds, path: preview?.[stage].path }}/>
      {preview && <>
        <div className="plan-actions" role="group" aria-label={t('planPreview')}>
          {(['sweep', 'mop'] as const).map(value => <button key={value} className="secondary-button" type="button"
            aria-pressed={stage === value} onClick={() => setStage(value)}>{t(value)}</button>)}
        </div>
        <p>{t('planPreviewLegend')}</p>
        {requiredZones !== undefined && requiredZones > preview.zoneLimit
          ? <p role="status">{t('planTooManyZones').replace('{required}', String(requiredZones)).replace('{limit}', String(preview.zoneLimit))}</p>
          : <p role="status">{t('planHardwarePending')}</p>}
        <label className="plan-confirm"><input type="checkbox" checked={reviewed} disabled={busy}
          onChange={event => setReviewed(event.target.checked)}/>{t('planConfirm')}</label>
        <div className="plan-actions">
          <button type="button" className="primary-button" disabled={!reviewed || locked || drawing}
            onClick={() => void submit('save')}>{t('planSave')}</button>
        </div>
      </>}
      {busy && <p role="status">{t('loading')}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      {problem && <p role="alert" className="dialog-error">{t(problem)}</p>}
    </form>}
  </Modal>;
}
