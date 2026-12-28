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
 * A Windows account name (https://learn.microsoft.com/windows/win32/api/lmaccess/ns-lmaccess-user_info_1):
 * without the characters that Windows forbids, so it can never carry another setting of the link.
 * @param {unknown} value @returns {value is string}
 */
export const isUserName = value =>
  typeof value === 'string' && value.trim() === value && /^[^"/\\[\]:;|=,+*?<>@\p{C}]{1,20}$/u.test(value);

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
 * The account name saves typing it. A link has no place for a password, and must not have one.
 * @param {string} computer @param {Device} device @param {string} [user]
 */
export function connectionLink(computer, device, user) {
  if (!isComputerName(computer)) throw new Error('Invalid computer name');
  if (user !== undefined && !isUserName(user)) throw new Error('Invalid account name');
  if (device === 'windows') return 'homehub-remote-desktop:connect';
  const name = user === undefined ? '' : encodeURIComponent(user);
  if (device === 'android') {
    const account = name && `&username=s:${name}`;
    return `intent:rdp://full%20address=s:${computer}:${port}${account}#Intent;package=${androidApp};end`;
  }
  return `rdp://full%20address=s%3A${computer}%3A${port}${name && `&username=s%3A${name}`}`;
}

/**
 * The button of the home page. Inside the Cloud site the page may not open an application by
 * itself, so it asks the site, which builds the link from its own configuration.
 * @param {{window: Window, document: Document, computer: unknown, cloudOrigin: string | undefined}} page
 */
export function createRemoteDesktop({ window, document, computer, cloudOrigin }) {
  const button = /** @type {HTMLButtonElement} */ (document.querySelector('#remote-desktop'));
  const name = isComputerName(computer) ? computer : null;
  const device = deviceKind(window.navigator);
  /** @type {string | undefined} */
  let user;

  button.addEventListener('click', () => {
    if (!name) return;
    if (window.parent === window) window.location.href = connectionLink(name, device, user);
    else if (cloudOrigin)
      window.parent.postMessage({ type: 'homehub:remote-desktop', version: 1, ...(user && { user }) }, cloudOrigin);
  });
  return {
    /**
     * @param {boolean} value whether this account may open the home computer
     * @param {string} [account] the Windows account of the home computer, when it is known
     */
    allow(value, account) {
      user = value && isUserName(account) ? account : undefined;
      button.hidden = !(value && name);
    },
  };
}
