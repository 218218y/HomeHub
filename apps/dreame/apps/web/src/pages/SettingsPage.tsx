import { decodeHealth } from '../../../../packages/api-contracts/decode';
import { useEffect, useState } from 'react';
import { boundedJson } from '../../../../../../shared/ui/react/device-client.ts';
import { HomeShortcutSettings } from '../../../../../../shared/ui/react/HomeShortcuts';
import releaseManifest from '../../../../package.json' with { type: 'json' };
import { mount, prefix } from '../api';
import { CleaningDefaults } from '../CleaningDefaults';
import { CommandJournal } from '../CommandJournal';
import { DefaultRobot } from '../DefaultRobot';
import { LazySection, lazyComponent } from '../LazySection';
import { dateTimeFormat } from '../robot/timeFormats';
import type { Dashboard } from '../robot/useDashboard';
import { setLanguage } from '../shell/Navigation';
import { StationMaintenanceControls } from '../StationMaintenance';
import type { DriveHosts } from './ControlPage';

const RobotSettings = lazyComponent(async () => (await import('../RobotSettings')).RobotSettings);
const VoiceSettings = lazyComponent(async () => (await import('../VoiceSettings')).VoiceSettings);
const CameraDiagnostics = lazyComponent(async () => (await import('../CameraDiagnostics')).CameraDiagnostics);
const HardwareValidation = lazyComponent(async () => (await import('../HardwareValidation')).HardwareValidation);

type Props = { dashboard: Dashboard };

/** Whether the engine runs under the HomeHub supervisor. Asked only while the settings are open. */
export function useSupervised({ session }: Dashboard, wanted: boolean) {
  const { available, engineVersion } = session;
  const [supervised, setSupervised] = useState<boolean>();
  useEffect(() => {
    if (!wanted || !available || !engineVersion) return;
    const abort = new AbortController();
    const refresh = async () => {
      try {
        const response = await fetch(mount + '/health', {
          cache: 'no-store',
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
        });
        const health = decodeHealth(await boundedJson(response, 64 * 1024));
        if (!abort.signal.aborted && response.ok && health.service === 'dreame-bridge')
          setSupervised(health.supervised);
      } catch {
        /* The service connection has its own status indicator. */
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [available, engineVersion, wanted]);
  return supervised;
}

export function SettingsPage({ dashboard, hosts, supervised }: Props & { hosts: DriveHosts; supervised?: boolean }) {
  return (
    <div className="settings-page">
      <RobotColumn dashboard={dashboard} />
      <div className="secondary-content">
        <DevicePanel dashboard={dashboard} hosts={hosts} supervised={supervised} />
        <Journal dashboard={dashboard} />
        <LanguagePanel dashboard={dashboard} />
      </div>
    </div>
  );
}

/** What is saved in the robot itself. */
function RobotColumn({ dashboard }: Props) {
  const { t, lang, demo, snapshot, session, robotView, robot, plan, command } = dashboard;
  const { view } = robotView;
  return (
    <div className="voice-settings-column">
      <VersionMismatch dashboard={dashboard} />
      {/* Sibling panels need distinct identities, even for the same robot.
          Reuse the runtime view so a new session cannot inherit an old draft. */}
      <LazySection key={`robot-settings:${view}`} t={t}>
        <RobotSettings
          settings={snapshot.deviceSettings}
          disabled={plan.anySettingDisabled}
          idle={plan.jobSettingsOpen}
          savedMapReady={
            snapshot.navigationMap != null && snapshot.maps.some(floor => floor.id === snapshot.navigationMap)
          }
          t={t}
          save={setting => command({ kind: 'setting', setting })}
        />
      </LazySection>
      <StationMaintenanceControls
        key={`settings-maintenance:${view}`}
        actions={snapshot.stationMaintenance}
        status={snapshot.stationStatus}
        disabled={plan.disabled || Boolean(robot.mapHold) || !robot.inactive}
        t={t}
        start={kind => command({ kind })}
      />
      {!demo && snapshot.deviceSettings?.volume != null && (
        <section className="panel detail">
          <h2>{t('locateRobot')}</h2>
          <p className="info-copy">{t('locateRobotHint')}</p>
          <button
            type="button"
            className="secondary-button"
            disabled={plan.settingsDisabled || !robot.inactive}
            onClick={() => void command({ kind: 'locate' })}
          >
            {t('locateRobot')}
          </button>
        </section>
      )}
      {!demo && snapshot.device && session.csrf && (
        <LazySection key={`voice-settings:${view}`} t={t}>
          <VoiceSettings
            device={snapshot.device.id}
            model={snapshot.device.model}
            csrf={session.csrf}
            disabled={plan.settingsDisabled}
            docked={robot.inactive && robot.phase === 'docked'}
            hebrew={lang === 'he'}
            text={t}
          />
        </LazySection>
      )}
    </div>
  );
}

function VersionMismatch({ dashboard }: Props) {
  const { t, demo, session } = dashboard;
  const { available, engineVersion } = session;
  if (demo || !available || !engineVersion || engineVersion === releaseManifest.version) return null;
  return (
    <section className="panel detail" role="alert" aria-label={t('engineVersionMismatchTitle')}>
      <h2>{t('engineVersionMismatchTitle')}</h2>
      <p className="info-copy">{t('engineVersionMismatchHint')}</p>
      <dl>
        <dt>{t('engineVersion')}</dt>
        <dd dir="ltr">{engineVersion}</dd>
        <dt>{t('webVersion')}</dt>
        <dd dir="ltr">{releaseManifest.version}</dd>
      </dl>
    </section>
  );
}

function DevicePanel({ dashboard, hosts, supervised }: Props & { hosts: DriveHosts; supervised?: boolean }) {
  const { t, demo, deviceId, snapshot, session, robotView, access, controlled, cleaningDefaults } = dashboard;
  const { devices, defaultDevice, csrf, available } = session;
  return (
    <section className="panel detail">
      <h2>{t('deviceSettings')}</h2>
      {!demo && <HomeShortcutSettings devices={snapshot.device ? [snapshot.device] : []} />}
      {controlled && (
        <div className="drive-host">
          <div className="drive-station-host" ref={hosts.setStationHost} />
          <div className="drive-host" ref={hosts.setDriveHost} />
        </div>
      )}
      <RobotPicker dashboard={dashboard} />
      {!demo && devices.length > 1 && defaultDevice && csrf && (
        <DefaultRobot
          devices={devices}
          value={defaultDevice}
          csrf={csrf}
          disabled={access.readOnlyAccount || !available}
          t={t}
          onChange={session.setDefaultDevice}
          onNotice={robotView.setNotice}
        />
      )}
      {!demo && deviceId && (
        <CleaningDefaults
          key={deviceId}
          model={cleaningDefaults}
          supported={snapshot.modes}
          disabled={access.readOnlyAccount || !available || !csrf}
          t={t}
        />
      )}
      <DeviceFacts dashboard={dashboard} supervised={supervised} />
      <DeviceActions dashboard={dashboard} />
    </section>
  );
}

function RobotPicker({ dashboard }: Props) {
  const { t, demo, session, access, account } = dashboard;
  const { devices, realState } = session;
  if (devices.length <= 1) return null;
  return (
    <label className="device-picker">
      <span>{t('switchRobot')}</span>
      <select
        value={demo ? '' : (realState.device?.id ?? '')}
        disabled={access.readOnlyAccount || account.busy || !session.available || !session.csrf}
        onChange={event => void account.chooseDevice(event.target.value, true)}
      >
        {(demo || !realState.device) && (
          <option value="" disabled>
            {t('selectDevice')}
          </option>
        )}
        {devices.map(device => (
          <option key={device.id} value={device.id} dir="auto">
            {device.name}
          </option>
        ))}
      </select>
    </label>
  );
}

const identifiedKeys = [
  'identifiedMultiFloorMap',
  'identifiedShortcuts',
  'identifiedCarpetRecognition',
  'identifiedAiDetection',
  'identifiedSelfWashBase',
  'identifiedAutoEmptyBase',
  'identifiedMopExtend',
  'identifiedDetergent',
  'identifiedCleaningProgress',
  'identified28',
  'identified38',
  'identified48',
  'identified51',
  'identified60',
  'identified61',
  'identified95',
] as const;

function DeviceFacts({ dashboard, supervised }: Props & { supervised?: boolean }) {
  const { t, lang, demo, snapshot, session } = dashboard;
  const dateFormat = dateTimeFormat(lang);
  const { freshness } = snapshot;
  return (
    <dl>
      <dt>{t('model')}</dt>
      <dd dir="auto">{snapshot.device?.model || '—'}</dd>
      <dt>{t('version')}</dt>
      <dd dir="auto">{snapshot.device?.firmware || '—'}</dd>
      {session.engineVersion && (
        <>
          <dt>{t('engineVersion')}</dt>
          <dd dir="ltr">{session.engineVersion}</dd>
        </>
      )}
      <dt>{t('webVersion')}</dt>
      <dd dir="ltr">{releaseManifest.version}</dd>
      {!demo && supervised != null && (
        <>
          <dt>{t('supervisor')}</dt>
          <dd>{t(supervised ? 'supervisorActive' : 'supervisorInactive')}</dd>
        </>
      )}
      {!demo && freshness && (
        <>
          <dt>{t('robotLastData')}</dt>
          <dd>{freshness.robotAt ? dateFormat.format(freshness.robotAt) : '—'}</dd>
          <dt>{t('geometryLastData')}</dt>
          <dd>{freshness.geometryAt ? dateFormat.format(freshness.geometryAt) : '—'}</dd>
          {freshness.discovery && (
            <>
              <dt>{t('detectedTitle')}</dt>
              <dd className="device-discovery">
                <details>
                  <summary>
                    {t(
                      freshness.discovery === 'saved'
                        ? 'savedDiscovery'
                        : freshness.discovery === 'current'
                          ? 'currentDiscovery'
                          : 'partialDiscovery',
                    )}
                  </summary>
                  <ul>
                    {identifiedKeys
                      .filter(key => freshness.identified?.includes(key))
                      .map(key => (
                        <li key={key}>{t(key)}</li>
                      ))}
                  </ul>
                  <small>{t('detectedHint')}</small>
                </details>
              </dd>
            </>
          )}
          <dt>HTTP</dt>
          <dd dir="auto">{freshness.http}</dd>
          <dt>MQTT</dt>
          <dd dir="auto">{freshness.mqtt}</dd>
        </>
      )}
    </dl>
  );
}

function DeviceActions({ dashboard }: Props) {
  const { t, demo, deviceId, snapshot, session, robotView, access, plan, account, scopedPath } = dashboard;
  const { realState } = session;
  const { view } = robotView;
  return (
    <div className="station-actions">
      {(!realState.device || account.needsLogin) && (
        <button className="secondary-button" disabled={access.readOnlyAccount} onClick={account.openConnection}>
          {t(account.needsLogin ? 'reauthRequired' : 'connect')}
        </button>
      )}
      {(realState.device || session.devices.length > 0) && (
        <button
          className="secondary-button"
          disabled={access.readOnlyAccount}
          onClick={() => void account.disconnect()}
        >
          {t('logout')}
        </button>
      )}
      <button className="secondary-button" onClick={() => dashboard.changeMode(!demo)}>
        {t(demo ? 'liveMode' : 'demoEnter')}
      </button>
      {!demo && session.available && !access.readOnlyAccount && (
        <a className="secondary-button" href={prefix + scopedPath('/diagnostics')} download="dreame-diagnostics.json">
          {t('diagnostics')}
        </a>
      )}
      {!demo && deviceId && access.liveData && !access.readOnlyAccount && (
        <LazySection key={`camera-diagnostics:${view}`} t={t}>
          <CameraDiagnostics path={scopedPath('/diagnostics/camera')} t={t} />
        </LazySection>
      )}
      {!demo && snapshot.device && !access.readOnlyAccount && (
        <LazySection key={`hardware:${view}:${snapshot.device.firmware}`} t={t}>
          <HardwareValidation
            device={snapshot.device}
            path={scopedPath('/diagnostics/hardware')}
            enabled={!plan.disabled}
            t={t}
          />
        </LazySection>
      )}
    </div>
  );
}

function Journal({ dashboard }: Props) {
  const { t, lang, demo, deviceId, snapshot, session, robotView, access, flights, scopedPath } = dashboard;
  if (demo || !deviceId || !session.available || !session.csrf) return null;
  return (
    <CommandJournal
      key={robotView.view}
      address={snapshot}
      scopedPath={scopedPath}
      busy={flights.pending || flights.stopping}
      readOnly={access.readOnlyAccount}
      csrf={session.csrf}
      dateFormat={dateTimeFormat(lang)}
      t={t}
    />
  );
}

function LanguagePanel({ dashboard }: Props) {
  const { t, lang } = dashboard;
  return (
    <section className="panel detail">
      <h2>{t('language')}</h2>
      <div className="segments">
        <button aria-pressed={lang === 'he'} onClick={() => setLanguage('he')}>
          {t('hebrew')}
        </button>
        <button aria-pressed={lang === 'en'} onClick={() => setLanguage('en')}>
          {t('english')}
        </button>
      </div>
    </section>
  );
}
