import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, MapPinOff, Plus, PencilLine, Trash2, ShieldCheck, ShieldOff } from 'lucide-react';
import type { Bounds, Command, MapData, Receipt, SavedLivingKitchen, Snapshot } from '../../../packages/api-contracts';
import {
  decodeExclusionRun,
  decodeLivingKitchenPreview,
  decodeSavedLivingKitchen,
} from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';
import { MapView } from './MapView';
import { Modal } from './Modal';
import { usableZones, zoneCovered } from './nativeShortcutZone';
import { useZonePreference } from './useZonePreference';
import { stoppableDrying, yieldDrying } from './dryingYield';
import { WorkConfirmation } from './WorkConfirmation';

type RunState = ReturnType<typeof decodeExclusionRun>;
const runLabels: Record<RunState['phase'], TextKey> = {
  idle: 'planIdle',
  preparing: 'planPreparing',
  sweeping: 'planSweeping',
  mopping: 'planMopping',
  native: 'planNativeLocal',
  restoring: 'planRestoring',
  recovery: 'planRecovery',
  completed: 'planCompleted',
  interrupted: 'planInterrupted',
  held: 'planHeld',
};

export function PlanCalibration({
  device,
  floor,
  map,
  csrf,
  t,
  open,
  setOpen,
  snapshot,
  mapReady,
  readOnly,
  canStart,
  canStop,
  canHold,
  canYield,
  canChooseArea,
  selectedArea,
  chooseArea,
  verifyShortcutStop,
  run,
  cancel,
}: {
  device: string;
  floor: string;
  map?: MapData;
  csrf: string;
  t: (key: TextKey) => string;
  open: boolean;
  setOpen: (isOpen: boolean) => void;
  mapReady: boolean;
  readOnly?: boolean;
  snapshot: Snapshot;
  canStart: boolean;
  canStop: boolean;
  canHold: boolean;
  // The pads are drying and an approved change may stop that first.
  canYield: boolean;
  run: (command: Command) => Promise<Receipt | undefined>;
  cancel: () => Promise<unknown>;
  canChooseArea: boolean;
  selectedArea?: SavedLivingKitchen;
  chooseArea: (entry?: SavedLivingKitchen) => void;
  verifyShortcutStop?: (run: string) => void;
}) {
  const base = `/devices/${encodeURIComponent(device)}/maps/${encodeURIComponent(floor)}`;
  const endpoint = `${base}/exclusion-plans`;
  const runEndpoint = `${base}/exclusion-run`;
  const [saved, setSaved] = useState<SavedLivingKitchen[]>();
  const [runState, setRunState] = useState<RunState>();
  const [editing, setEditing] = useState<SavedLivingKitchen>();
  const [name, setName] = useState('');
  const [bounds, setBounds] = useState<Bounds>();
  const [margin, setMargin] = useState('0');
  const [drawing, setDrawing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<TextKey>();
  const [notice, setNotice] = useState<TextKey>();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [preference, changePreference] = useZonePreference(device);
  const optionsId = useId();
  const inFlight = useRef(false);
  const generation = useRef(0);
  const coordinated = snapshot.coordinationArmed === true;
  const sharedHold = snapshot.sharedRun?.mapHold;
  const held = runState?.phase === 'held';
  const localActive = !!runState && !['idle', 'completed', 'interrupted', 'held'].includes(runState.phase);
  const coordinationKnown = snapshot.coordinationUnknown !== true && !!snapshot.coordinationUpdatedAt;
  const active = Boolean(snapshot.sharedRun || snapshot.exclusionBusy || localActive);
  const locked = busy || readOnly || !map || !mapReady || saved === undefined;
  // The zone waiting for approval to stop the drying.
  const [dryingZone, setDryingZone] = useState<SavedLivingKitchen>();
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => flight.current?.abort(), []);
  const canApply =
    canStart && !active && !held && !!map?.revision && mapReady && !!runState && (!coordinated || canHold);
  // What a change that first waits for the drying to stop must see: the newest props.
  const latest = useRef({ canApply, snapshot, map, run });
  latest.current = { canApply, snapshot, map, run };
  const owner = (entry: SavedLivingKitchen) => held && runState?.plan === entry.id && runState.floor === floor;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const entries = await read(endpoint, decodeSavedLivingKitchen, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) {
          setSaved(entries);
          setProblem(old => (old === 'planLoadFailed' ? undefined : old));
        }
      } catch {
        if (!controller.signal.aborted && !inFlight.current && version === generation.current)
          setProblem('planLoadFailed');
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const version = generation.current;
      try {
        const state = await read(runEndpoint, decodeExclusionRun, 'GET', undefined, undefined, controller.signal);
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) setRunState(state);
      } catch {
        if (!controller.signal.aborted && !inFlight.current && version === generation.current) setRunState(undefined);
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [runEndpoint, snapshot.exclusionBusy]);

  function choose(entry?: SavedLivingKitchen) {
    setEditing(entry);
    setName(entry?.name ?? '');
    setBounds(entry?.calibration.tableExclusion);
    setMargin(String(entry?.calibration.marginMm ?? 0));
    setDrawing(!entry);
    setProblem(undefined);
    setNotice(undefined);
    setOpen(true);
  }
  async function changeDefinition(body: object) {
    if (locked || inFlight.current) return;
    inFlight.current = true;
    generation.current++;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      const result = await read(endpoint, decodeLivingKitchenPreview, 'POST', body, csrf);
      setSaved(result.saved);
      setNotice('zoneSaved');
      setOpen(false);
    } catch (error) {
      setProblem(
        error instanceof ApiError && error.status === 422
          ? 'zoneInvalidGeometry'
          : error instanceof ApiError && error.status === 409
            ? 'zoneEditConflict'
            : 'planLoadFailed',
      );
    } finally {
      generation.current++;
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function perform(entry: SavedLivingKitchen, action: 'apply' | 'remove') {
    const { map, run } = latest.current;
    if (
      inFlight.current ||
      readOnly ||
      (action === 'apply' && !latest.current.canApply) ||
      (action === 'remove' && (!owner(entry) || !canStop))
    )
      return;
    inFlight.current = true;
    generation.current++;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    try {
      if (coordinated && action === 'apply' && map?.revision) {
        await run({
          kind: 'coordinatedShortcut',
          floor,
          revision: map.revision,
          shortcut: entry,
          overrides: {},
          mapOnly: true,
        });
      } else {
        const state = await read(
          runEndpoint,
          decodeExclusionRun,
          'POST',
          { id: entry.id, action, ...(action === 'apply' ? { expected: entry } : {}) },
          csrf,
        );
        setRunState(state);
      }
    } catch {
      setProblem('planManualFailed');
      setRunState(undefined);
    } finally {
      generation.current++;
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function applyAfterDrying(entry: SavedLivingKitchen) {
    if (inFlight.current || readOnly || !canYield) return;
    const controller = (flight.current = new AbortController());
    inFlight.current = true;
    setBusy(true);
    setProblem(undefined);
    setNotice('zoneStoppingDrying');
    let outcome: Awaited<ReturnType<typeof yieldDrying>> = 'stopFailed';
    try {
      outcome = await yieldDrying({
        stop: () => latest.current.run({ kind: 'stopDry' }),
        signal: controller.signal,
        drying: () => stoppableDrying(latest.current.snapshot),
        ready: () => latest.current.canApply,
      });
    } catch {
      /* Not seen to stop. */
    }
    inFlight.current = false;
    setBusy(false);
    setNotice(undefined);
    if (controller.signal.aborted) return;
    if (outcome === 'ready') await perform(entry, 'apply');
    else setProblem(outcome === 'stopFailed' ? 'zoneDryingNotStopped' : 'zoneDryingNotReady');
  }
  const clearance = margin === '' ? NaN : Number(margin);
  const marginValid = Number.isInteger(clearance) && clearance >= 0 && clearance <= 65535;
  const expanded: Bounds | undefined =
    bounds && marginValid
      ? [bounds[0] - clearance, bounds[1] - clearance, bounds[2] + clearance, bounds[3] + clearance]
      : undefined;
  const fits =
    !!map &&
    !!expanded &&
    expanded[2] - expanded[0] >= 100 &&
    expanded[3] - expanded[1] >= 100 &&
    expanded[0] >= map.bounds[0] &&
    expanded[1] >= map.bounds[1] &&
    expanded[2] <= map.bounds[2] &&
    expanded[3] <= map.bounds[3];
  const editLocked = locked || Boolean(editing && (owner(editing) || sharedHold));
  const clear = () => {
    setBounds(undefined);
    setDrawing(true);
  };
  const status =
    sharedHold === 'held'
      ? 'mapHoldNative'
      : sharedHold === 'removing'
        ? 'mapHoldRemoving'
        : sharedHold === 'review'
          ? 'mapHoldReview'
          : 'mapHoldApplying';
  const usable = usableZones(saved, map);
  useEffect(() => {
    if (selectedArea && saved && !saved.some(entry => JSON.stringify(entry) === JSON.stringify(selectedArea))) {
      chooseArea(undefined);
      setProblem('zoneEditConflict');
    }
  }, [saved, selectedArea, chooseArea]);
  // The zone the row acts on. A held zone is always the one shown, and a chosen zone
  // that no longer exists is never replaced without the person choosing.
  const current =
    saved?.find(owner) ??
    (preference.plan === undefined ? (usable[0] ?? saved?.[0]) : saved?.find(entry => entry.id === preference.plan));
  const ownsCurrent = !!current && owner(current);
  const applied = !!sharedHold || (ownsCurrent && !coordinated);
  const coveredCurrent = !!current && !!map && zoneCovered(current, map);
  const yields = canYield && !active && !held && !!runState && (!coordinated || coordinationKnown);
  const toggleDisabled = sharedHold
    ? !canStop || busy || sharedHold === 'removing'
    : applied
      ? busy || !canStop
      : locked || (!!current && (!(canApply || yields) || coveredCurrent || !usable.includes(current)));
  function toggle() {
    if (sharedHold)
      void run({
        kind: snapshot.sharedRun!.nativeHoldControl ? 'removeMapHold' : 'coordinatedStop',
        run: snapshot.sharedRun!.id,
      });
    else if (current && applied) void perform(current, 'remove');
    else if (current && yields) setDryingZone(current);
    else if (current) void perform(current, 'apply');
    else if (saved?.length) setOptionsOpen(true);
    else choose();
  }
  return (
    <section className="control-group plan-card zone-card" aria-label={t('zoneTitle')}>
      <div className="zone-row">
        <button
          type="button"
          className="secondary-button zone-toggle"
          data-active={applied || undefined}
          disabled={toggleDisabled}
          onClick={toggle}
        >
          {applied ? <ShieldOff size={17} aria-hidden="true" /> : <ShieldCheck size={17} aria-hidden="true" />}
          <span>{t(applied ? 'planManualRemove' : 'planManualApply')}</span>
        </button>
        <button
          type="button"
          className="secondary-button zone-more"
          aria-expanded={optionsOpen}
          aria-controls={optionsId}
          aria-label={current ? `${t('zoneOptions')}: ${current.name}` : t('zoneOptions')}
          onClick={() => setOptionsOpen(value => !value)}
        >
          <MapPinOff size={16} aria-hidden="true" />
          <bdi>{current?.name ?? t('zoneChooseOne')}</bdi>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </div>
      {sharedHold && (
        <p role="status" className="plan-run-status">
          {t(
            snapshot.coordinationUnknown
              ? 'coordinatedStatusStale'
              : snapshot.shortcutReview
                ? 'shortcutReview'
                : status,
          )}
        </p>
      )}
      {sharedHold && snapshot.shortcutReview && verifyShortcutStop && (
        <button
          type="button"
          className="secondary-button"
          disabled={!canStop || busy}
          onClick={() => verifyShortcutStop(snapshot.sharedRun!.id)}
        >
          {t('verifyShortcutStop')}
        </button>
      )}
      {!sharedHold && runState && runState.phase !== 'idle' && (
        <p className="plan-run-status" role="status">
          {t(held && runState.restriction !== 'active' ? 'planHeldUnverified' : runLabels[runState.phase])}
        </p>
      )}
      {!sharedHold && localActive && (
        <button type="button" className="secondary-button" disabled={!canStop} onClick={() => void cancel()}>
          {t('cancelWork')}
        </button>
      )}
      {coveredCurrent && !applied && <p className="info-copy">{t('planRestrictionPermanent')}</p>}
      {mapReady && current && !usable.includes(current) && <p className="info-copy">{t('zoneInvalidGeometry')}</p>}
      {!active && !busy && snapshot.workActive === true && (
        <p className="info-copy">{t(yields ? 'zoneDryingFirst' : 'zoneRobotBusy')}</p>
      )}
      {coordinated && !canHold && !active && snapshot.workActive !== true && mapReady && (
        <p className="info-copy">{t(coordinationKnown ? 'mapHoldUnavailable' : 'mapHoldCoordinationReconnect')}</p>
      )}
      {!mapReady && <p className="info-copy">{t('planActiveMap')}</p>}
      {selectedArea && !optionsOpen && (
        <p className="info-copy" role="status">
          {t('zoneIncludeInPlan')}: <bdi>{selectedArea.name}</bdi>
        </p>
      )}
      {optionsOpen && (
        <div id={optionsId} className="zone-options">
          {saved?.length ? (
            <ul className="plan-quick-list">
              {saved.map(entry => {
                const covered = !!map && zoneCovered(entry, map);
                const owns = owner(entry);
                const restriction = owns
                  ? runState?.restriction === 'active'
                    ? 'planRestrictionOn'
                    : 'planRestrictionUnknown'
                  : covered && sharedHold === 'held'
                    ? 'planRestrictionOn'
                    : covered && !sharedHold
                      ? 'planRestrictionPermanent'
                      : 'planRestrictionOff';
                const editDisabled = locked || owns || Boolean(sharedHold);
                return (
                  <li key={entry.id} className="plan-shortcut-tile">
                    <div className="plan-tile-title">
                      <label className="zone-choice">
                        <input
                          type="radio"
                          name={optionsId}
                          checked={current?.id === entry.id}
                          disabled={applied || held}
                          onChange={() => changePreference({ ...preference, plan: entry.id })}
                        />
                        <strong dir="auto">{entry.name}</strong>
                      </label>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={editDisabled}
                        aria-label={`${t('zoneEdit')} ${entry.name}`}
                        onClick={() => choose(entry)}
                      >
                        <PencilLine size={16} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        disabled={editDisabled}
                        aria-label={`${t('zoneDelete')} ${entry.name}`}
                        onClick={() => {
                          if (window.confirm(`${t('zoneDelete')} ${entry.name}?`))
                            void changeDefinition({ action: 'remove', id: entry.id, expected: entry });
                        }}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <div
                      className="plan-restriction-state"
                      data-state={owns || (covered && sharedHold === 'held') ? 'active' : 'inactive'}
                      role="status"
                    >
                      <MapPinOff size={16} />
                      {t(restriction)}
                    </div>
                    {(canChooseArea || selectedArea?.id === entry.id) && (
                      <button
                        type="button"
                        className="secondary-button"
                        aria-pressed={selectedArea?.id === entry.id}
                        disabled={
                          selectedArea?.id !== entry.id && (locked || !canChooseArea || !usable.includes(entry))
                        }
                        onClick={() => chooseArea(selectedArea?.id === entry.id ? undefined : entry)}
                      >
                        <ShieldCheck size={16} />
                        {t('zoneIncludeInPlan')}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            saved && <p className="info-copy">{t('zoneInstructions')}</p>
          )}
          <button type="button" className="secondary-button zone-new" disabled={locked} onClick={() => choose()}>
            <Plus size={17} />
            {t('zoneNew')}
          </button>
        </div>
      )}
      {!open && problem && (
        <p role="alert" className="dialog-error">
          {t(problem)}
        </p>
      )}
      {!open && notice && <p role="status">{t(notice)}</p>}
      {dryingZone && (
        <WorkConfirmation
          title={t('zoneStopDryingTitle')}
          description={t('zoneStopDryingHelp')}
          target={dryingZone.name}
          targetLabel={t('planManualApply')}
          keepLabel={t('keepDrying')}
          keepHint={t('keepWorkHint')}
          closeLabel={t('close')}
          confirmLabel={t('zoneStopDryingApply')}
          disabled={busy || !(yields || canApply)}
          close={() => setDryingZone(undefined)}
          confirm={() => {
            setDryingZone(undefined);
            void (canApply ? perform(dryingZone, 'apply') : applyAfterDrying(dryingZone));
          }}
        />
      )}
      {open && (
        <Modal
          title={t('zoneTitle')}
          closeLabel={t('close')}
          close={() => {
            if (!busy) setOpen(false);
          }}
          className="plan-calibration"
        >
          <p className="info-copy">{t('zoneInstructions')}</p>
          {map && (
            <form
              onSubmit={event => {
                event.preventDefault();
                if (fits && !editLocked && !drawing && name.trim())
                  void changeDefinition({
                    action: 'saveZone',
                    revision: map.revision,
                    bounds,
                    marginMm: clearance,
                    previous: editing?.id ?? null,
                    expected: editing,
                    name: name.trim(),
                  });
              }}
            >
              <div className="plan-fields">
                <label>
                  {t('zoneName')}
                  <input
                    maxLength={40}
                    value={name}
                    onChange={event => setName(event.target.value)}
                    disabled={editLocked}
                  />
                </label>
                <label>
                  {t('planMargin')}
                  <input
                    type="number"
                    min={0}
                    max={65535}
                    step={1}
                    value={margin}
                    onChange={event => setMargin(event.target.value)}
                    disabled={editLocked}
                  />
                </label>
              </div>
              <div className="plan-actions">
                <button
                  type="button"
                  className="secondary-button"
                  aria-pressed={drawing}
                  disabled={editLocked}
                  onClick={() => setDrawing(value => !value)}
                >
                  {t('planDraw')}
                </button>
                {bounds && (
                  <button type="button" className="secondary-button" disabled={editLocked} onClick={clear}>
                    {t('planClear')}
                  </button>
                )}
              </div>
              {drawing && <p role="status">{t('planDrawHint')}</p>}
              <MapView
                map={map}
                deviceId={`plan-${device}`}
                demo={false}
                scope="zone"
                scopeLocked={editLocked}
                rooms={[]}
                toggleRoom={() => undefined}
                maps={[]}
                mapId={map.id}
                setMapId={() => undefined}
                canEdit={false}
                canSave={false}
                saveEdit={async () => undefined}
                t={t}
                planArea={{
                  exclusion: expanded ?? bounds,
                  resize:
                    !editLocked && !drawing && bounds
                      ? {
                          bounds,
                          limits: marginValid
                            ? [
                                map.bounds[0] + clearance,
                                map.bounds[1] + clearance,
                                map.bounds[2] - clearance,
                                map.bounds[3] - clearance,
                              ]
                            : map.bounds,
                          onChange: setBounds,
                          onRemove: clear,
                        }
                      : undefined,
                  onMark:
                    !editLocked && drawing
                      ? area => {
                          setBounds(area);
                          setDrawing(false);
                        }
                      : undefined,
                }}
              />
              <button
                type="submit"
                className="primary-button"
                disabled={editLocked || drawing || !fits || !name.trim()}
              >
                {t('zoneSave')}
              </button>
              {busy && <p role="status">{t('loading')}</p>}
              {problem && (
                <p role="alert" className="dialog-error">
                  {t(problem)}
                </p>
              )}
            </form>
          )}
          {!mapReady && <p role="status">{t('mapNeedsRefresh')}</p>}
        </Modal>
      )}
    </section>
  );
}
