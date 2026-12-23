import { decodeProbe, probeFields as fields, type Probe } from '../../../packages/api-contracts/decode';
import { useState } from 'react';
import type { Device } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { read } from './api';
import { Modal } from './Modal';

const checks = [
  'hardwareRead',
  'start',
  'pause',
  'resume',
  'cancelWork',
  'dock',
  'rooms',
  'hardwareMultiRoom',
  'zone',
  'replaceWorkTitle',
  'hardwareRoute',
  'hardwareProfiles',
  'schedules',
  'wash',
  'stopWash',
  'dry',
  'stopDry',
  'empty',
  'consumables',
  'hardwareStation',
  'history',
  'photos',
  'hardwareMap',
] as const;
type Check = (typeof checks)[number];
type Result = 'passed' | 'failed' | 'skipped';
type Run = { probe?: Probe; minutes?: number; area?: number };
type Report = { checks: Partial<Record<Check, Result>>; runs: [Run, Run] };

const emptyReport = (): Report => ({ checks: {}, runs: [{}, {}] });

export function HardwareValidation({
  device,
  path,
  enabled,
  t,
}: {
  device: Device;
  path: string;
  enabled: boolean;
  t: (key: TextKey) => string;
}) {
  const key = `dreame.hardware.${device.id}.${device.firmware}`;
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<Report>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as Report | null;
      if (saved?.checks && saved.runs?.length === 2) return saved;
    } catch {
      /* Browser storage is optional. */
    }
    return emptyReport();
  });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  function update(change: (current: Report) => Report) {
    setReport(current => {
      const next = change(current);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* The report can still be exported. */
      }
      return next;
    });
  }
  function setRun(index: number, change: Partial<Run>) {
    update(current => ({
      ...current,
      runs: current.runs.map((run, i) => (i === index ? { ...run, ...change } : run)) as [Run, Run],
    }));
  }
  async function capture(index: number) {
    setBusy(true);
    setFailed(false);
    try {
      const {
        model,
        firmware,
        engineVersion,
        mode,
        phase,
        battery,
        cleanGenius,
        suction,
        observedAt,
        readMillis,
        routeProbe,
      } = await read(path, decodeProbe);
      if (model !== device.model || firmware !== device.firmware || !routeProbe)
        throw new Error('unexpected hardware probe');
      const route = Object.fromEntries(
        fields.map(field => [field, typeof routeProbe[field] === 'number' ? routeProbe[field] : null]),
      );
      setRun(index, {
        probe: {
          model,
          firmware,
          engineVersion,
          mode,
          phase,
          battery,
          cleanGenius,
          suction,
          observedAt,
          readMillis,
          routeProbe: route,
        },
      });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  function download() {
    const url = URL.createObjectURL(
      new Blob(
        [
          JSON.stringify(
            {
              schema: 1,
              model: device.model,
              firmware: device.firmware,
              exportedAt: new Date().toISOString(),
              physicalObservations: checks.map(check => ({ check, result: report.checks[check] || 'notTested' })),
              routeComparison: report.runs,
            },
            null,
            2,
          ),
        ],
        { type: 'application/json' },
      ),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'dreame-hardware-validation.json';
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <>
      <button type="button" className="secondary-button" onClick={() => setOpen(true)}>
        {t('hardwareValidation')}
      </button>
      {open && (
        <Modal title={t('hardwareValidation')} closeLabel={t('close')} close={() => setOpen(false)}>
          <p>{t('hardwareHelp')}</p>
          <details open>
            <summary>{t('hardwareRoute')}</summary>
            <p>{t('hardwareRouteHelp')}</p>
            <div className="schedule-fields">
              {report.runs.map((run, index) => (
                <fieldset key={index} className="schedule-form">
                  <legend>{t(index === 0 ? 'hardwareBaseline' : 'hardwareComparison')}</legend>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={!enabled || busy}
                    onClick={() => void capture(index)}
                  >
                    {t('hardwareCapture')}
                  </button>
                  {run.probe && (
                    <>
                      <output dir="ltr">
                        CleanRoute {run.probe.routeProbe.cleanRoute ?? '—'} · CleanType{' '}
                        {run.probe.routeProbe.cleanType ?? '—'} · {t('wetness')} {run.probe.routeProbe.wetness ?? '—'}
                      </output>
                      <output dir="ltr">
                        SuctionMax {run.probe.routeProbe.suctionMax ?? '—'} · BackWashType{' '}
                        {run.probe.routeProbe.backWashType ?? '—'} · 4:23 mid {run.probe.routeProbe.washInterval ?? '—'}
                      </output>
                      <output dir="ltr">
                        AI 4:22 {run.probe.routeProbe.aiObstacleMask ?? '—'} · LargeParticlesBoost bit{' '}
                        {run.probe.routeProbe.aiObstacleMask == null
                          ? '—'
                          : (run.probe.routeProbe.aiObstacleMask & 2048) !== 0
                            ? 1
                            : 0}
                      </output>
                      <output dir="ltr">
                        28:86 {run.probe.routeProbe.mopPressureRaw ?? '—'} · 28:46{' '}
                        {run.probe.routeProbe.mopTemperatureRaw ?? '—'} · 28:47{' '}
                        {run.probe.routeProbe.batteryChargeLimitRaw ?? '—'}
                      </output>
                    </>
                  )}
                  <label>
                    {t('hardwareMinutes')}
                    <input
                      type="number"
                      min=".01"
                      max="999"
                      step=".01"
                      value={run.minutes ?? ''}
                      onChange={event =>
                        setRun(index, {
                          minutes: event.target.validity.valid ? event.target.valueAsNumber || undefined : undefined,
                        })
                      }
                    />
                  </label>
                  <label>
                    {t('hardwareArea')}
                    <input
                      type="number"
                      min=".01"
                      max="999"
                      step=".01"
                      value={run.area ?? ''}
                      onChange={event =>
                        setRun(index, {
                          area: event.target.validity.valid ? event.target.valueAsNumber || undefined : undefined,
                        })
                      }
                    />
                  </label>
                  {run.minutes && run.area && (
                    <output>
                      {(run.minutes / run.area).toFixed(2)} {t('hardwareDensity')}
                    </output>
                  )}
                </fieldset>
              ))}
            </div>
            {failed && <p role="alert">{t('hardwareReadFailed')}</p>}
          </details>
          <details>
            <summary>{t('hardwareChecklist')}</summary>
            <div className="schedule-form">
              {checks.map(check => (
                <label key={check}>
                  {t(check)}
                  <select
                    value={report.checks[check] ?? ''}
                    onChange={event => {
                      const value = event.target.value as Result | '';
                      update(current => ({ ...current, checks: { ...current.checks, [check]: value || undefined } }));
                    }}
                  >
                    <option value="">{t('hardwareNotTested')}</option>
                    <option value="passed">{t('hardwarePassed')}</option>
                    <option value="failed">{t('hardwareFailed')}</option>
                    <option value="skipped">{t('hardwareSkipped')}</option>
                  </select>
                </label>
              ))}
            </div>
          </details>
          <button type="button" className="primary-button" onClick={download}>
            {t('diagnostics')}
          </button>
        </Modal>
      )}
    </>
  );
}
