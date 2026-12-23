// @ts-check
import { access } from 'node:fs/promises';

export const preflight = process.env.HOMEHUB_PREFLIGHT === '1';

/** @param {import('node:http').Server} server @param {() => void | Promise<void>} [drain] */
export function managedShutdown(server, drain) {
  const path = process.env.HOMEHUB_STOP_FILE;
  if (!path) return;
  /** @type {Set<import('node:stream').Duplex>} */
  const upgrades = new Set();
  server.prependListener('upgrade', (_request, socket) => {
    upgrades.add(socket);
    socket.once('close', () => upgrades.delete(socket));
  });
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    const requested = await access(path).then(
      () => true,
      () => false,
    );
    checking = false;
    if (!requested) return;
    clearInterval(timer);
    const hardClose = setTimeout(() => server.closeAllConnections(), 5000);
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of upgrades) socket.destroy();
    await closed;
    clearTimeout(hardClose);
    if (drain) await drain();
  }, 300).unref();
}
