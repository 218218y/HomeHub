// The requests of one open speaker. Every speaker connection has its own lease, and only that lease closes it.
import { readJson } from './bounded-json.js';

/**
 * @typedef {{accepted: true, metrics?: unknown, probe?: unknown, dropped?: unknown}} Receipt
 * @typedef {{view: string | undefined, lease: string, generation: number, probe: number | undefined}} Lease
 */

/** @param {typeof fetch} request @param {string} address */
export const talkRequests =
  (request, address) =>
  /**
   * @param {Lease & {pcma?: boolean, cancel?: AbortController}} turn
   * @param {'start' | 'frames' | 'stop'} action
   * @param {string[]} [packets]
   * @returns {Promise<Receipt>}
   */
  (turn, action, packets) => {
    const signal =
      action === 'stop'
        ? AbortSignal.timeout(3200)
        : AbortSignal.any([...(turn.cancel ? [turn.cancel.signal] : []), AbortSignal.timeout(4500)]);
    return request(address, {
      method: 'POST',
      keepalive: action === 'stop',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Camera-Action': 'talk' },
      body: JSON.stringify({
        view: turn.view,
        lease: turn.lease,
        generation: turn.generation,
        action,
        packets,
        ...(action === 'start' && turn.pcma && { codec: 'pcma' }),
        ...(action === 'start' && turn.probe && { probe: true, frameMs: turn.probe }),
      }),
    }).then(async response => {
      if (response.ok) {
        const receipt = /** @type {Receipt | null | undefined} */ (
          await readJson(response, signal, 64 * 1024).catch(() => undefined)
        );
        // HTTP success alone does not prove that the native worker accepted a command.
        if (receipt?.accepted === true) return receipt;
        throw new Error('invalid talk receipt');
      }
      if (action === 'stop') {
        const error = /** @type {{error?: unknown} | null} */ (
          await readJson(response, signal, 64 * 1024).catch(() => null)
        );
        throw Object.assign(new Error('speaker stop unconfirmed'), {
          reconnect: response.status === 410 || error?.error === 'cameraUnavailable',
        });
      }
      await response.body?.cancel();
      throw new Error('speaker unavailable');
    });
  };
