import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

export async function worker(binary, request, timeoutMs, { failureReport = false, signal } = {}) {
  signal?.throwIfAborted();
  const child = spawn(binary, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];
  let bytes = 0;
  let stderr = '',
    errorBytes = 0;
  const cancel = AbortSignal.timeout(timeoutMs);
  let force;
  let interrupted = false;
  const closeInput = () => {
    if (force) return;
    child.stdin.end();
    force = setTimeout(() => child.kill(), 5000);
  };
  const interrupt = () => {
    interrupted = true;
    closeInput();
  };
  signal?.addEventListener('abort', interrupt, { once: true });
  cancel.addEventListener('abort', closeInput, { once: true });
  process.once('SIGINT', interrupt);
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes <= 20 * 1024 * 1024) chunks.push(chunk);
    else if (!force) closeInput();
  });
  child.stderr.on('data', chunk => {
    errorBytes += chunk.length;
    if (errorBytes <= 8192) stderr += chunk.toString();
  });
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('Could not launch Camera Device')));
      child.once('close', resolve);
      child.stdin.write(JSON.stringify(request) + '\n');
      if (request.operation === 'inventory') child.stdin.end();
    });
    if (interrupted || cancel.aborted || signal?.aborted) throw new Error('Camera diagnostic cancelled or timed out');
    if (code !== 0 || bytes > 20 * 1024 * 1024) {
      const safeCode = stderr.match(
        /^\{"error":"(invalidRequest|invalidCamera|profileUnavailable|profileSignIn|unsupported|transport|deviceAuthentication|deviceAuthResponse|cameraUnavailable|cameraCancelled|timedOut)"\}\r?$/m,
      )?.[1];
      if (failureReport && bytes <= 20 * 1024 * 1024 && safeCode) {
        // A failed trial is evidence, not a completed observation. Never expose raw stderr.
        let report;
        try {
          report = JSON.parse(Buffer.concat(chunks).toString());
        } catch {
          /* Failure before media open. */
        }
        return { report, error: safeCode };
      }
      throw new Error(safeCode ? 'Camera Device: ' + safeCode : 'Camera Device did not return a bounded result');
    }
    const report = JSON.parse(Buffer.concat(chunks).toString());
    return failureReport ? { report } : report;
  } finally {
    clearTimeout(force);
    cancel.removeEventListener('abort', closeInput);
    process.removeListener('SIGINT', interrupt);
    signal?.removeEventListener('abort', interrupt);
  }
}

export async function verifyRuntime(directory) {
  const binary = path.join(directory, 'camera-device.exe');
  const manifest = JSON.parse(
    (await readFile(path.join(directory, 'camera-device.json'), 'utf8')).replace(/^\uFEFF/, ''),
  );
  const pin = JSON.parse(await readFile(new URL('../build/bridge-source.json', import.meta.url), 'utf8'));
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(binary)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  if (
    manifest.sha256 !== sha256 ||
    manifest.bridgeRevision !== pin.revision ||
    manifest.bridgeSourceSha256 !== pin.internalSha256 ||
    manifest.bridgeBackportRevision !== pin.backportRevision ||
    manifest.go2rtcLibrary !== pin.go2rtc
  ) {
    throw new Error('Camera Device does not match its manifest and the project source pin');
  }
  return { binary, sha256 };
}

export async function archiveIdle(port) {
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const { device, service } = await response.json();
  if (
    !response.ok ||
    service !== 'camera-hub' ||
    !['archiveRequests', 'cameraLeases', 'sessions', 'processes', 'controlReservations'].every(
      field => device?.[field] === 0,
    )
  ) {
    throw new Error('The managed Archive service is not idle');
  }
}
