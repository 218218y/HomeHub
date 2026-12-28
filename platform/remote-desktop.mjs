// @ts-check
// Opens the screen of the home computer over RDP from the home page. HomeHub only names the
// computer: Windows itself listens, asks for the account and draws the screen. The Cloud site
// loads this file too (scripts/build-cloud-web.mts), so both sides write the same link.
/** @typedef {'windows' | 'android' | 'other'} Device */

const port = 3389;
// "Windows App", formerly Microsoft Remote Desktop.
const androidApp = 'com.microsoft.rdc.androidx';

/**
 * @param {{userAgent?: string, userAgentData?: {platform?: string}}} navigator
 * @returns {Device}
 */
export function deviceKind({ userAgent, userAgentData }) {
  const platform = userAgentData?.platform || userAgent || '';
  return /Windows/i.test(platform) ? 'windows' : /Android/i.test(platform) ? 'android' : 'other';
}

/** @param {unknown} value @returns {value is string} */
export const isComputerName = value =>
  typeof value === 'string' && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(value);

/**
 * Windows has no link of its own for this, so the installation of HomeHub registers one that runs
 * Remote Desktop Connection for the home computer (InstallHomeHubRemoteDesktop, scripts/Common.ps1).
 * That command is fixed: nothing written in the link reaches it.
 * Elsewhere this is the link of Microsoft's app: rdp://full%20address=s:NAME:PORT. As it is, a
 * browser takes it for a link with an invalid port and refuses it.
 * On Android the whole link stands inside an intent link, which the browser does not take apart, and
 * the app receives it to the letter. With the colons encoded the app opens but finds no computer
 * (error 0x104). The link also names the app, so a device without it is sent to its page in the store.
 * On other devices the colons are encoded. That form was not tried on a real one.
 * @param {string} computer @param {Device} device
 */
export function connectionLink(computer, device) {
  if (!isComputerName(computer)) throw new Error('Invalid computer name');
  if (device === 'windows') return 'homehub-remote-desktop:connect';
  if (device === 'android') return `intent:rdp://full%20address=s:${computer}:${port}#Intent;package=${androidApp};end`;
  return `rdp://full%20address=s%3A${computer}%3A${port}`;
}

/**
 * What Remote Desktop Connection opens on Windows. It holds no account and shares no drive or printer.
 * @param {string} computer
 */
export function connectionFile(computer) {
  if (!isComputerName(computer)) throw new Error('Invalid computer name');
  return [
    `full address:s:${computer}:${port}`,
    'screen mode id:i:2',
    'authentication level:i:2',
    'enablecredsspsupport:i:1',
    'redirectclipboard:i:1',
    'redirectprinters:i:0',
    'drivestoredirect:s:',
    '',
  ].join('\r\n');
}

/**
 * The button of the home page. Inside the Cloud site the page may not open an application by
 * itself, so it asks the site, which builds the link from its own configuration.
 * @param {{window: Window, document: Document, computer: unknown, cloudOrigin: string | undefined}} page
 */
export function createRemoteDesktop({ window, document, computer, cloudOrigin }) {
  const button = /** @type {HTMLButtonElement} */ (document.querySelector('#remote-desktop'));
  const help = /** @type {HTMLElement} */ (document.querySelector('#remote-desktop-help'));
  const text = /** @type {HTMLElement} */ (document.querySelector('#remote-desktop-text'));
  const save = /** @type {HTMLButtonElement} */ (document.querySelector('#remote-desktop-file'));
  const name = isComputerName(computer) ? computer : null;
  const device = deviceKind(window.navigator);

  button.addEventListener('click', () => {
    if (!name) return;
    if (window.parent === window) window.location.href = connectionLink(name, device);
    else if (cloudOrigin) window.parent.postMessage({ type: 'homehub:remote-desktop', version: 1 }, cloudOrigin);
    // A page cannot know whether the application opened, so the other way is always beside it.
    text.textContent =
      device === 'windows'
        ? 'השליטה מרחוק נפתחת ב"חיבור לשולחן עבודה מרוחק" של Windows. אם לא נפתחה, מעדכנים את HomeHub במחשב הזה, או מורידים קובץ חיבור.'
        : `החיבור נפתח ביישום Windows. אם לא נפתח, מוסיפים ביישום מחשב חדש בשם \u2066${name}\u2069, או פותחים בו את קובץ החיבור.`;
    help.hidden = false;
  });
  save.addEventListener('click', () => {
    if (!name) return;
    const url = URL.createObjectURL(new Blob([connectionFile(name)], { type: 'application/rdp' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'HomeHub.rdp';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
  return {
    /** @param {boolean} value whether this account may open the home computer */
    allow(value) {
      button.hidden = !(value && name);
      if (button.hidden) help.hidden = true;
    },
  };
}
