// What happens after a picture is lost: another try, a search for the new address of the camera, or a message.
import { readJson } from './bounded-json.js';
import { checked, decodeLocateResult } from './camera-http.js';
import { canStartPlayback, isArchived } from './live-choice.js';
import { devices, page } from './live-page.js';
import { clearPlayback, reconcile } from './live-player.js';
import {
  canVerifyRejectedAddress,
  nativeBusy,
  recoverNative,
  repairedEnginePeers,
  reserveAddressLookup,
  shouldLocateAfterTransport,
  verifiedAddressRetry,
} from './live-policy.js';
import { updateTile } from './live-tile.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Camera} Camera
 * @typedef {import('./live-page.js').Player} Player
 */

const disconnected = 'השידור נותק. המערכת תנסה להתחבר שוב.';
const transportError = 'מנוע השידור לא קיבל תשובה מהמצלמה. המערכת תנסה להתחבר שוב.';
const publicNetwork = 'Windows מסווג את רשת המצלמה כציבורית. ברשת ביתית מוכרת, שנה את פרופיל הרשת לפרטי.';
const missingFirewallRule =
  'חסר כלל חומת אש למנוע go2rtc של HomeHub. במחשב שמריץ את המנוע, הפעילו Manage.cmd camera-network ואשרו ב־Windows.';
/** @type {Partial<Record<string, string>>} */
const nativeFailureMessages = {
  addressConflict:
    'מכשיר אחר ברשת משתמש בכתובת של המצלמה ומפריע לחיבור. קבעו בנתב כתובת קבועה ושונה לכל אחד מהם. המערכת תנסה להתחבר שוב.',
  deviceAuthentication: 'המצלמה דחתה את אימות החיבור הישיר. בדקו את חשבון Xiaomi וכתובת המצלמה.',
  deviceAuthResponse: 'התקבלה תשובת אימות לא תקינה מהמצלמה. אפשר לנסות להתחבר שוב.',
  livePeerClosed: 'המצלמה הודיעה על סיום החיבור. המערכת תנסה להתחבר שוב.',
  liveReadTimeout: 'פג זמן ההמתנה לנתונים מהמצלמה. המערכת תנסה להתחבר שוב.',
  liveReadEOF: 'חיבור המדיה נסגר. המערכת תנסה להתחבר שוב.',
  liveReadFailed: 'קריאת המדיה נכשלה. המערכת תנסה להתחבר שוב.',
  profileSignIn: 'לא התקבל אישור מחשבון Xiaomi לחיבור הישיר.',
  profileUnavailable: 'פרטי החיבור הישיר לחשבון Xiaomi אינם זמינים.',
  timedOut: 'החיבור הישיר לא הושלם בזמן.',
  initialFrameTimeout: 'החיבור הישיר נפתח, אך טרם התקבל פריים.',
  unverifiedBuild: 'אימות מנוע Xiaomi נכשל. אפשר לבדוק את ההתקנה בבדיקת השירותים.',
  engineUnavailable: 'אי אפשר לאמת ששידור go2rtc השתחרר. רעננו את המצלמות ונסו שוב.',
};

/** @param {Camera} camera @param {number} delay */
export function retryAfter(camera, delay) {
  clearTimeout(camera.retryTimer);
  camera.retryTimer = setTimeout(() => {
    camera.retryTimer = undefined;
    reconcile();
  }, delay);
}

/** @param {Camera} camera */
function waitForCamera(camera, message = disconnected) {
  camera.error = message;
  retryAfter(camera, Math.min(60000, 15000 * 2 ** Math.min(2, Math.max(0, camera.retries - 3))));
}

/** @param {Camera} camera @param {Player | null} player @param {string} [failure] */
export function recoverPlayback(camera, player, failure) {
  failure ??= 'playbackError';
  if (!camera.wanted || camera.player !== player) return;
  if (camera.attempt) camera.attempt.reason = failure;
  if (camera.catalogPending || isArchived(camera)) {
    clearPlayback(camera, true);
    return;
  }
  const checkNetwork = failure === 'transport';
  const authRejected = failure === 'deviceAuthentication';
  const canVerifyAddress =
    authRejected &&
    page.canControl &&
    camera.features?.locate &&
    canStartPlayback(camera) &&
    canVerifyRejectedAddress(camera, [...devices.values()], Date.now());
  const canLocate =
    page.canControl &&
    canStartPlayback(camera) &&
    shouldLocateAfterTransport(camera, [...devices.values()], Date.now(), failure, camera.attempt?.firstFrameMs);
  if (camera.native) {
    const retries = camera.nativeRetries ?? 0;
    const action = recoverNative(failure, retries);
    clearPlayback(camera, true);
    camera.authAddressBlocked = authRejected;
    const message = nativeFailureMessages[failure];
    if (action === 'retry') {
      camera.nativeRetries = retries + 1;
      if (canLocate && camera.features?.locate) void locateCamera(camera, { checkNetwork: true, direct: true });
      else {
        if (message) camera.error = message;
        retryAfter(camera, nativeBusy(failure) ? 2000 : 750 * 2 ** retries + Math.floor(Math.random() * 250));
      }
    } else if (action === 'backoff') {
      camera.nativeRetries = Math.min(7, retries + 1);
      camera.error = nativeBusy(failure) ? 'ממתין לשחרור המצלמה. המערכת תנסה שוב.' : (message ?? disconnected);
      retryAfter(camera, Math.min(60000, 1500 * 2 ** camera.nativeRetries) + Math.floor(Math.random() * 1000));
    } else {
      camera.nativeFailed = true;
      camera.recoveryBlocked = true;
      camera.error = nativeBusy(failure)
        ? 'המצלמה בשימוש בחיבור אחר. אפשר לנסות שוב לאחר שחרור החיבור.'
        : (message ?? 'החיבור הישיר נכשל. אפשר לנסות שוב.');
      if (canVerifyAddress) void locateCamera(camera, { authRejected: true });
    }
    updateTile(camera);
    reconcile();
    return;
  }
  if (failure === 'engineAuthorization') {
    clearPlayback(camera, true);
    camera.engineAuthBlocked = true;
    camera.recoveryBlocked = true;
    camera.error = 'go2rtc דורש אימות חשבון Xiaomi. אפשר לבחור Xiaomi בהגדרות.';
    if (
      page.canControl &&
      !camera.engineRepairAttempted &&
      camera.features?.locate &&
      canVerifyRejectedAddress(camera, [...devices.values()], Date.now())
    ) {
      camera.engineRepairAttempted = true;
      void locateCamera(camera, { engineRepair: true });
    }
    updateTile(camera);
    reconcile();
    return;
  }
  if (!mount && failure === 'format' && !camera.useWebRTC && window.RTCPeerConnection) {
    camera.useWebRTC = true;
    clearPlayback(camera, true);
    retryAfter(camera, 500);
    return;
  }
  const delay = [750, 2000][camera.retries++];
  if (delay) retryAfter(camera, delay);
  else if (canLocate) {
    clearPlayback(camera, true);
    void locateCamera(camera, { checkNetwork });
    return;
  } else
    waitForCamera(
      camera,
      checkNetwork
        ? camera.networkWarning || transportError
        : failure === 'mediaBuffer'
          ? 'הנגן לא הצליח להמשיך לעבד את הווידאו. הצפייה תחודש אוטומטית.'
          : undefined,
    );
  clearPlayback(camera, true);
  reconcile();
}

/**
 * @param {Camera} camera
 * @param {{checkNetwork?: boolean, direct?: boolean, authRejected?: boolean, engineRepair?: boolean}} options
 */
async function locateCamera(camera, { checkNetwork, direct, authRejected, engineRepair }) {
  /** @type {NonNullable<Camera['locating']>} */
  const controller = new AbortController();
  camera.locating = controller;
  reserveAddressLookup(camera, [...devices.values()], Date.now() + 120000);
  controller.checkingNetwork = checkNetwork;
  updateTile(camera);
  /** @type {string | undefined} */
  let settingsError;
  let message = checkNetwork ? transportError : disconnected;
  let changed = false;
  let addressChanged = false;
  try {
    if (checkNetwork) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]);
      const issue = await fetch(mount + '/api/cameras/' + camera.id + '/live-network', {
        signal,
      })
        .then(response => (response.ok ? readJson(response, signal, 64 * 1024) : null))
        .then(
          report => /** @type {{issue?: unknown} | null} */ (report)?.issue,
          () => undefined,
        );
      if (controller.signal.aborted) return;
      camera.networkWarning =
        issue === 'publicCameraNetwork'
          ? publicNetwork
          : issue === 'missingCameraFirewallRule' && !direct
            ? missingFirewallRule
            : undefined;
      if (camera.networkWarning) message = camera.networkWarning;
      if (issue === 'publicCameraNetwork') {
        // Keep the shared discovery cooldown even if the network check failed.
        return;
      }
      if (!camera.features?.locate) return;
      controller.checkingNetwork = false;
      updateTile(camera);
    }
    const path = mount + '/api/devices/' + camera.id + '/locate' + (engineRepair ? '?repair=engine' : '');
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]);
    const response = await checked(
      fetch(path, {
        method: 'POST',
        headers: { 'X-Camera-Action': 'locate' },
        signal,
      }),
    );
    const result = decodeLocateResult(await readJson(response, signal, 64 * 1024));
    ({ changed, addressChanged } = result);
    if (result.retryInMs !== undefined) {
      reserveAddressLookup(camera, [...devices.values()], Date.now() + result.retryInMs);
    }
  } catch (failure) {
    const { code, message } = /** @type {Error & {code?: string}} */ (failure);
    if (['profileSignIn', 'addressSettingsInvalid', 'addressSettingsUnreadable'].includes(code ?? ''))
      settingsError = message;
  } finally {
    if (camera.locating === controller) {
      camera.locating = undefined;
      if (authRejected) {
        // Only an actual, verified address change can reopen a rejected
        // camera. A failed/unchanged lookup keeps both lenses fenced.
        for (const item of verifiedAddressRetry(camera, [...devices.values()], addressChanged)) {
          item.authAddressBlocked = false;
          item.recoveryBlocked = false;
          item.nativeFailed = false;
          item.nativeRetries = 0;
          item.retries = 0;
          item.error = undefined;
          item.networkWarning = undefined;
          updateTile(item);
        }
        if (settingsError) camera.error = settingsError;
      } else if (engineRepair) {
        if (changed) {
          for (const item of repairedEnginePeers(camera, [...devices.values()])) {
            item.engineAuthBlocked = false;
            item.engineRepairAttempted = true;
            item.recoveryBlocked = false;
            item.error = undefined;
            updateTile(item);
          }
        } else if (settingsError) camera.error = settingsError;
      } else if (changed) {
        camera.retries = 0;
        camera.nativeFailed = false;
        camera.useWebRTC = false;
      } else if (settingsError) {
        camera.recoveryBlocked = true;
        camera.error = settingsError;
      } else waitForCamera(camera, message);
      updateTile(camera);
      reconcile();
    }
  }
}
