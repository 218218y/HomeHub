import { readJson } from './bounded-json.js';
// Shown even while the camera works: only the router can separate the two devices.
/** @param {unknown} conflicts */
function describeAddressConflicts(conflicts) {
  if (!Array.isArray(conflicts)) return '';
  return conflicts
    .filter(({ host, other } = {}) => /^[\d.]{7,15}$/.test(host) && /^[a-f\d:]{17}$/.test(other))
    .map(
      ({ host, other }) =>
        ' · כתובת המצלמה ' + host + ' משמשת גם מכשיר נוסף (' + other + '). קבעו בנתב כתובת קבועה ושונה לכל אחד מהם',
    )
    .join('');
}

// The one-line service summary shown in camera settings.
/**
 * The part of the answer of /health that this line reads.
 * @typedef {{
 *   go2rtc: {available: boolean, streamsReadable: boolean, version: string | null},
 *   build?: {baseVersion?: string, backportVersion?: string, sha256?: string, go2rtcLibrary?: string} | null,
 *   device: {
 *     issue: string | null, manifestVerified: boolean, sessions: number, processes: number,
 *     addressSettingsIssue?: string | null, addressRecoveryPending?: number, addressRecoveryOrphans?: number | null,
 *     addressRecoveryIssue?: string | null, addressConflicts?: unknown
 *   }
 * }} Health
 */
/** @param {Health} health */
export function describeCameraHealth(health) {
  const engine = !health.go2rtc.available
    ? 'go2rtc אינו זמין'
    : !health.go2rtc.streamsReadable
      ? 'go2rtc פועל, רשימת הערוצים אינה זמינה'
      : 'go2rtc ' + health.go2rtc.version;
  /** @type {Partial<Record<string, string>>} */
  const issues = {
    missingExecutable: 'מנוע ההקלטות חסר',
    missingConfiguration: 'הגדרות המצלמות חסרות',
    invalidConfiguration: 'מנוע ההקלטות לא הצליח לקרוא את ההגדרות',
    inventoryUnavailable: 'מנוע ההקלטות לא השיב לבדיקת הקטלוג',
    unverifiedBuild: 'גרסת מנוע ההקלטות אינה תואמת למניפסט',
    addressSettingsInvalid: 'קובץ כתובות פגום. הקובץ המקורי נשמר',
    addressSettingsUnreadable: 'קובץ כתובות אינו נגיש',
  };
  const device = issues[health.device.issue ?? ''] ?? 'מנוע ההקלטות זמין';
  const settingsIssue = issues[health.device.addressSettingsIssue ?? ''];
  const build = health.device.manifestVerified ? health.build : null;
  const bridge =
    build && /^\d+\.\d+\.\d+$/.test(build.baseVersion ?? '')
      ? 'Xiaomi מותאם · בסיס ' +
        build.baseVersion +
        (/^\d+\.\d+\.\d+$/.test(build.backportVersion ?? '') ? ' · תיקונים מ־' + build.backportVersion : '') +
        (/^[a-f0-9]{64}$/.test(build.sha256 ?? '') ? ' · בנייה ' + build.sha256?.slice(0, 8) : '') +
        (/^\d+\.\d+\.\d+$/.test(build.go2rtcLibrary ?? '') ? ' · go2rtc פנימי ' + build.go2rtcLibrary : '') +
        ' · גיבוב תואם'
      : '';
  return (
    [engine, bridge, device].filter(Boolean).join(' · ') +
    ' · ' +
    health.device.sessions +
    ' חיבורים ישירים · ' +
    health.device.processes +
    ' תהליכי מצלמות' +
    (settingsIssue ? ' · ' + settingsIssue : '') +
    (health.device.addressRecoveryPending ? ' · שחזור כתובות ערוצים ממתין' : '') +
    (health.device.addressRecoveryOrphans
      ? ' · ' +
        health.device.addressRecoveryOrphans +
        ' עסקאות מתייחסות לערוצים ששונו או הוסרו. אפשר לחדש את השחזור בהחזרת הגדרת הערוצים.'
      : '') +
    describeAddressConflicts(health.device.addressConflicts) +
    (health.device.addressRecoveryIssue ? ' · יומן שחזור הכתובות אינו נגיש או פגום' : '')
  );
}

/**
 * @param {{
 *   mount: string, active: () => boolean,
 *   update: (state: {serviceStatus?: string, serviceBusy?: boolean, serviceReport?: boolean}) => void
 * }} options
 */
export function createServiceCheck({ mount, update, active }) {
  /** @type {AbortController | undefined} */
  let current;
  return {
    async run() {
      if (current || !active()) return;
      const request = (current = new AbortController());
      update({ serviceStatus: 'בודק שירותים…', serviceBusy: true, serviceReport: false });
      try {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
        const result = await fetch(mount + '/health', { signal });
        if (!result.ok) throw new Error('Camera Hub health is unavailable');
        const health = /** @type {Health} */ (await readJson(result, signal, 256 * 1024));
        const serviceStatus = describeCameraHealth(health);
        if (!request.signal.aborted) update({ serviceStatus, serviceReport: true });
      } catch {
        if (!request.signal.aborted) update({ serviceStatus: 'לא התקבל מענה מהשירות המקומי' });
      } finally {
        if (current === request) {
          current = undefined;
          update({ serviceBusy: false });
        }
      }
    },
    cancel() {
      if (current) update({ serviceStatus: '', serviceBusy: false });
      current?.abort();
      current = undefined;
    },
  };
}
