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
 * The link that Microsoft's app accepts on Android, iOS and macOS. Windows registers no such link.
 * Microsoft writes the colons as they are, but then the link has an invalid port and a browser that
 * follows the URL standard refuses it. Encoded, the app decodes the same text.
 * On Android it names the app, so that a device without it is sent to its page in the store.
 * @param {string} computer @param {Device} device
 */
export function connectionLink(computer, device) {
  if (!isComputerName(computer)) throw new Error('Invalid computer name');
  const target = `//full%20address=s%3A${computer}%3A${port}`;
  return device === 'android' ? `intent:${target}#Intent;scheme=rdp;package=${androidApp};end` : 'rdp:' + target;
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
 * itself, and does not know which computer is the home one: the site tells it, and opens the link.
 * @param {{window: Window, document: Document, scope: string | undefined, cloudOrigin: string | undefined}} page
 */
export function createRemoteDesktop({ window, document, scope, cloudOrigin }) {
  const button = /** @type {HTMLButtonElement} */ (document.querySelector('#remote-desktop'));
  const help = /** @type {HTMLElement} */ (document.querySelector('#remote-desktop-help'));
  const text = /** @type {HTMLElement} */ (document.querySelector('#remote-desktop-text'));
  const save = /** @type {HTMLButtonElement} */ (document.querySelector('#remote-desktop-file'));
  const framed = window.parent !== window;
  const device = deviceKind(window.navigator);
  let computer = framed || scope === 'this-pc' ? null : window.location.hostname;
  let allowed = false;

  function render() {
    button.hidden = !(allowed && computer);
    if (button.hidden) help.hidden = true;
  }
  function download() {
    if (!computer) return;
    const url = URL.createObjectURL(new Blob([connectionFile(computer)], { type: 'application/x-rdp' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'HomeHub.rdp';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  button.addEventListener('click', () => {
    if (!computer) return;
    if (device === 'windows') download();
    else if (!framed) window.location.href = connectionLink(computer, device);
    else if (cloudOrigin) window.parent.postMessage({ type: 'homehub:remote-desktop', version: 1 }, cloudOrigin);
    text.textContent =
      device === 'windows'
        ? 'ירד קובץ חיבור בשם HomeHub.rdp. פותחים אותו ונכנסים עם חשבון Windows של מחשב הבית. אפשר לשמור אותו ולהשתמש בו שוב.'
        : `החיבור נפתח ביישום Windows. אם לא נפתח, מוסיפים ביישום מחשב חדש בשם \u2066${computer}\u2069, או פותחים בו את קובץ החיבור.`;
    save.hidden = device === 'windows';
    help.hidden = false;
  });
  save.addEventListener('click', download);
  if (framed)
    window.addEventListener('message', event => {
      const data = event.data;
      if (event.source !== window.parent || event.origin !== cloudOrigin) return;
      if (data?.type !== 'homehub:home-computer' || data.version !== 1 || !isComputerName(data.name)) return;
      computer = data.name;
      render();
    });
  return {
    /** @param {boolean} value whether this account may open the home computer */
    allow(value) {
      allowed = value;
      render();
    },
  };
}
