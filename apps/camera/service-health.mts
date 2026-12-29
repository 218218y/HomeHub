// What the supervisor and the management page learn of this service.
import type { createDeviceService } from './device-service.mts';
import { engineInfo, readEngineStreams } from './engine-client.mts';
import { preflight } from './managed-http.mts';
import { engineVersion, version } from './server-profile.mts';

export async function serviceHealth(devices: ReturnType<typeof createDeviceService>) {
  const [go2rtc, streamState, { build, ...device }] = await Promise.all([
    engineInfo(),
    readEngineStreams().catch(() => undefined),
    devices.health(),
  ]);
  const versionMatches = engineVersion === null || go2rtc.version?.replace(/^v/, '') === engineVersion;
  const streamsReadable = Boolean(streamState);
  const engineReady = go2rtc.available && versionMatches && streamsReadable;
  const nativeReady = device.available && device.manifestVerified;
  const independentNative = nativeReady && device.directChannels > 0;
  const ready = preflight ? engineReady && nativeReady : engineReady || independentNative;
  const degradation =
    go2rtc.available && !versionMatches
      ? 'engineVersionMismatch'
      : (device.addressRecoveryIssue ??
        device.addressSettingsIssue ??
        (device.addressRecoveryOrphans
          ? 'addressRecoveryOrphaned'
          : device.addressRecoveryPending
            ? 'addressRecoveryPending'
            : !device.manifestVerified
              ? 'unverifiedBuild'
              : !device.available
                ? 'nativeDeviceUnavailable'
                : device.archiveCache.failedDeletions
                  ? 'archiveCacheCleanupPending'
                  : !engineReady
                    ? 'engineUnavailable'
                    : null));
  return {
    service: 'camera-hub',
    version,
    processId: process.pid,
    ready,
    status: ready && !degradation ? 'ready' : 'degraded',
    degradation,
    go2rtc: { ...go2rtc, streamsReadable },
    independentNative,
    device,
    build,
  };
}
