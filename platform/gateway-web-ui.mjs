// @ts-check
import { createPublicKey } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { writeAtomicJson } from './atomic-json.mjs';
import { openWebUiCache } from './web-ui-cache.mjs';
import {
  gatewayDashboardApi,
  manifestName,
  readBounded,
  signatureName,
  verifyWebUiManifest,
  WebUiReleaseError,
  webUiAssets,
} from './web-ui-release.mjs';

const configName = 'web-ui-gateway.json';
const channel = 'gateway';
const maximumConfig = 8192;
const minute = 60000;

/**
 * @typedef {{ version: 1, enabled: boolean, source: string, trustedPublicKey: string, minimumSequence: number, refreshMinutes: number }} Settings
 * @typedef {{ value: Settings, source: string | null, trustedKey: import('node:crypto').KeyObject }} Config
 * @typedef {{ descriptor: string, config: Config, policy: import('./web-ui-release.mjs').WebUiPolicy, ready: ReturnType<typeof openWebUiCache> }} Entry
 * @typedef {(url: URL, init: RequestInit) => Promise<Response>} FeedRequest
 */

/** @param {unknown} value */
function httpsSource(value) {
  if (value === 'local') return null;
  if (typeof value !== 'string' || value.length > 1024 || !/^https:\/\//.test(value))
    throw new WebUiReleaseError('Use a fixed HTTPS Web UI source or local');
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    value.includes('%') ||
    !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(url.pathname) ||
    value !== url.href
  ) {
    throw new WebUiReleaseError('Use a canonical HTTPS directory URL with a trailing slash');
  }
  return url.href;
}

/** @param {unknown} value */
function publicKey(value) {
  if (
    typeof value !== 'string' ||
    !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(value)
  ) {
    throw new WebUiReleaseError('Use an Ed25519 public key in PEM format');
  }
  let key;
  try {
    key = createPublicKey(value);
  } catch {
    throw new WebUiReleaseError('Invalid Ed25519 public key');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new WebUiReleaseError('Use an Ed25519 public key');
  return key;
}

/**
 * @param {unknown} input
 * @returns {Config}
 */
function parseSettings(input) {
  // Every field is checked before the value is returned as Settings.
  const value = /** @type {Record<string, any>} */ (input);
  if (
    !value ||
    value.version !== 1 ||
    typeof value.enabled !== 'boolean' ||
    !Number.isSafeInteger(value.minimumSequence) ||
    value.minimumSequence < 1 ||
    !Number.isSafeInteger(value.refreshMinutes) ||
    value.refreshMinutes < 0 ||
    value.refreshMinutes > 1440 ||
    (value.refreshMinutes > 0 && value.refreshMinutes < 5) ||
    Object.keys(value).some(
      key => !['version', 'enabled', 'source', 'trustedPublicKey', 'minimumSequence', 'refreshMinutes'].includes(key),
    )
  ) {
    throw new WebUiReleaseError('Invalid Web UI settings');
  }
  const source = httpsSource(value.source);
  if (!source && value.refreshMinutes) throw new WebUiReleaseError('Automatic updates need an HTTPS source');
  return { value: /** @type {Settings} */ (value), source, trustedKey: publicKey(value.trustedPublicKey) };
}

/**
 * @param {FeedRequest} request
 * @param {URL} url
 * @param {number} limit
 * @param {AbortSignal} signal
 */
async function readRemote(request, url, limit, signal) {
  const response = await request(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new WebUiReleaseError('Web UI feed returned an unavailable or oversized file');
  }
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new WebUiReleaseError('Web UI feed file exceeds its signed size');
      parts.push(value);
    }
    return Buffer.concat(parts, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * @param {string} directory
 * @param {{ request?: FeedRequest }} [options]
 */
export function gatewayWebUi(directory, { request = fetch } = {}) {
  /** @type {Entry | undefined} */
  let current;
  /** @type {string | undefined} */
  let issue;
  /** @type {Promise<void> | undefined} */
  let operation;
  let nextRefresh = 0;
  /** @type {Promise<unknown>} */
  let managed = Promise.resolve();
  const shutdown = new AbortController();

  /**
   * @template T
   * @param {() => T | Promise<T>} task
   * @returns {Promise<T>}
   */
  function serialize(task) {
    const result = managed.then(task);
    managed = result.catch(() => {});
    return result;
  }

  async function settings() {
    const bytes = await readBounded(directory, configName, maximumConfig).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return bytes && parseSettings(JSON.parse(bytes.toString('utf8')));
  }

  /** @returns {Promise<Entry | undefined>} */
  async function openPolicy() {
    let config;
    try {
      config = await settings();
    } catch {
      config = null;
      issue = 'invalidSettings';
    }
    const descriptor = config?.value.enabled && JSON.stringify(config.value);
    if (descriptor && current?.descriptor === descriptor) return current;
    current = undefined;
    if (!descriptor || !config) return;
    const policy = {
      channel,
      connectorApi: gatewayDashboardApi,
      trustedKey: config.trustedKey,
      minimumSequence: config.value.minimumSequence,
    };
    const entry = { descriptor, policy, config, ready: openWebUiCache(join(directory, 'web-ui-gateway'), policy) };
    current = entry;
    try {
      await entry.ready;
    } catch (error) {
      if (current === entry) {
        current = undefined;
        issue = 'cacheUnavailable';
      }
      throw error;
    }
    return current === entry ? entry : undefined;
  }

  /** @param {string} [id] */
  async function snapshot(id) {
    const entry = await openPolicy().catch(() => undefined);
    if (!entry || current !== entry || shutdown.signal.aborted) return null;
    const verified = await (await entry.ready).snapshot(id);
    // Recheck the trust policy after the disk read, including key revocation.
    if (!verified || (await openPolicy().catch(() => undefined)) !== entry || shutdown.signal.aborted) return null;
    return verified;
  }

  async function status() {
    const entry = await openPolicy();
    const cache = entry && (await entry.ready);
    const cacheStatus = await cache?.status().catch(() => null);
    return {
      enabled: !!entry,
      connectorApi: gatewayDashboardApi,
      source: entry ? (entry.config.source ? 'https' : 'local') : null,
      minimumSequence: entry?.policy.minimumSequence ?? null,
      refreshMinutes: entry?.config.value.refreshMinutes ?? 0,
      current: null,
      previous: null,
      highest: null,
      serving: null,
      issue: cache && !cacheStatus ? 'cacheUnavailable' : (issue ?? null),
      ...cacheStatus,
    };
  }

  /** @param {Entry} entry */
  async function refresh(entry) {
    if (!entry.config.source) throw new WebUiReleaseError('Configure an HTTPS Web UI feed before refreshing');
    const cache = await entry.ready;
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(25000)]);
    const [manifest, signature] = await Promise.all([
      readRemote(request, new URL(manifestName, entry.config.source), 8192, signal),
      readRemote(request, new URL(signatureName, entry.config.source), 64, signal),
    ]);
    const next = verifyWebUiManifest(manifest, signature, entry.policy);
    const before = await cache.status();
    if (
      next.release.sequence < before.highest ||
      (next.release.sequence === before.highest && next.id !== before.configuredRelease)
    ) {
      throw new WebUiReleaseError('Web UI feed would replay an earlier release');
    }
    if (next.id === before.serving) return;
    const folder = new URL('releases/' + next.id + '/', entry.config.source);
    const files = new Map([
      [manifestName, manifest],
      [signatureName, signature],
    ]);
    for (const name of webUiAssets) {
      const expected = next.release.files[name];
      if (!expected) throw new WebUiReleaseError('Invalid Web UI release asset record');
      files.set(name, await readRemote(request, new URL(name, folder), expected.size, signal));
    }
    signal.throwIfAborted();
    if ((await openPolicy()) !== entry) throw new WebUiReleaseError('Web UI policy changed while downloading');
    await cache.activate(files);
  }

  /** @param {readonly (string | undefined)[]} args */
  async function operate(args) {
    const [action, source, keyFile, floor, interval] = args;
    if (action === 'status') return status();
    if (action === 'configure') {
      if (!keyFile || !isAbsolute(keyFile))
        throw new WebUiReleaseError('Provide the absolute path of the trusted public PEM');
      // Read the key from the operator's file. The HTTPS feed cannot choose it.
      const trustedPublicKey = (
        await readBounded(dirname(keyFile), basename(keyFile), maximumConfig).catch(error => {
          if (error.code === 'ENOENT') throw new WebUiReleaseError('Trusted public key file was not found');
          throw error;
        })
      ).toString('utf8');
      const value = {
        version: 1,
        enabled: true,
        source,
        trustedPublicKey,
        minimumSequence: Number(floor),
        refreshMinutes: Number(interval ?? 0),
      };
      parseSettings(value);
      await writeAtomicJson(join(directory, configName), value, 2, '\n');
      nextRefresh = 0;
    } else if (action === 'disable') {
      const config = await settings();
      if (config) await writeAtomicJson(join(directory, configName), { ...config.value, enabled: false }, 2, '\n');
    } else {
      const entry = await openPolicy();
      if (!entry) throw new WebUiReleaseError('Configure Web UI trust first');
      const cache = await entry.ready;
      if (action === 'refresh') {
        try {
          await refresh(entry);
        } catch (error) {
          issue = 'refreshFailed';
          throw error;
        }
      } else if (action === 'import') {
        if (!source || !isAbsolute(source))
          throw new WebUiReleaseError('Provide the absolute directory of a signed Web UI release');
        await cache.activate(source, { recover: true });
      } else if (action === 'rollback') await cache.rollback();
      else if (action === 'factory') await cache.rollback({ factory: true });
      else throw new WebUiReleaseError('Unknown Web UI operation');
    }
    issue = undefined;
    return status();
  }

  return {
    async selection() {
      return (await snapshot())?.id;
    },
    /**
     * @param {string} id
     * @param {string} name
     */
    async asset(id, name) {
      return (await snapshot(id))?.files.get(name);
    },
    command: (/** @type {readonly (string | undefined)[]} */ args) =>
      serialize(() => {
        if (shutdown.signal.aborted) throw new WebUiReleaseError('The gateway is shutting down');
        return operate(args);
      }),
    tick(now = Date.now()) {
      if (shutdown.signal.aborted || operation || now < nextRefresh) return;
      operation = serialize(async () => {
        const entry = await openPolicy();
        nextRefresh = now + (entry?.config.value.refreshMinutes || 1) * minute;
        if (!entry?.config.value.refreshMinutes) return;
        await refresh(entry);
        issue = undefined;
      })
        .catch(() => {
          issue = 'refreshFailed';
          nextRefresh = now + 5 * minute;
        })
        .finally(() => {
          operation = undefined;
        });
    },
    async close() {
      shutdown.abort();
      await managed;
    },
  };
}
