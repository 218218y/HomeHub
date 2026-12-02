import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { parseArgs } from 'node:util';

async function worker(binary, request, timeoutMs) {
  const child = spawn(binary, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];
  let bytes = 0;
  let stderr = '', errorBytes = 0;
  const cancel = AbortSignal.timeout(timeoutMs);
  let force;
  const closeInput = () => {
    if (force) return;
    child.stdin.end();
    force = setTimeout(() => child.kill(), 5000);
  };
  const interrupt = () => closeInput();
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
    if (code !== 0 || bytes > 20 * 1024 * 1024) {
      const safeCode = stderr.match(/^\{"error":"(invalidRequest|invalidCamera|profileUnavailable|profileSignIn|unsupported|transport|deviceAuthentication|cameraUnavailable|cameraCancelled|timedOut)"\}\r?$/m)?.[1];
      throw new Error(safeCode ? 'Camera Device: ' + safeCode : 'Camera Device did not return a bounded result');
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    clearTimeout(force);
    cancel.removeEventListener('abort', closeInput);
    process.removeListener('SIGINT', interrupt);
  }
}

async function verifyRuntime(directory) {
  const binary = path.join(directory, 'camera-device.exe');
  const manifest = JSON.parse((await readFile(path.join(directory, 'camera-device.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const pin = JSON.parse(await readFile(new URL('../build/bridge-source.json', import.meta.url), 'utf8'));
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(binary)) digest.update(chunk);
  const sha256 = digest.digest('hex');
  if (manifest.sha256 !== sha256 || manifest.bridgeRevision !== pin.revision ||
    manifest.bridgeSourceSha256 !== pin.internalSha256 || manifest.bridgeBackportRevision !== pin.backportRevision) {
    throw new Error('Camera Device does not match its manifest and the project source pin');
  }
  return { binary, sha256 };
}

function oldestBefore(value) {
  const date = value === undefined ? new Date() : new Date(value);
  if (value === undefined) date.setUTCHours(0, 0, 0, 0);
  return date.getTime() / 1000;
}

async function archiveIdle(port) {
  const origin = 'http://127.0.0.1:' + port;
  const response = await fetch(origin + '/health', { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const { device, service } = await response.json();
  if (!response.ok || service !== 'camera-hub' ||
    !['archiveRequests', 'cameraLeases', 'sessions', 'processes'].every(field => device?.[field] === 0)) {
    throw new Error('The managed Archive service is not idle');
  }
}

async function privateCapturePath(value) {
  if (process.platform !== 'win32') throw new Error('Private capture requires the Windows Camera Device worker');
  const root = await realpath(process.env.LOCALAPPDATA);
  const directory = path.resolve(value);
  const canonical = await realpath(directory);
  const relative = path.relative(root, canonical);
  if (!(await lstat(directory)).isDirectory() || canonical.toLowerCase() !== directory.toLowerCase() ||
    !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Use a private, non-reparse directory under LocalAppData');
  }
  const check = [
    "$ErrorActionPreference='Stop'",
    '$acl=[IO.Directory]::GetAccessControl($env:HOMEHUB_ARCHIVE_PRIVATE_PATH)',
    '$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])',
    'if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user -or !$rules.Count -or',
    '    @($rules | Where-Object { $_.AccessControlType -eq "Allow" -and $_.IdentityReference.Value -notin @($user,"S-1-5-18") }).Count) { exit 1 }',
  ].join('\n');
  try {
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', check], { windowsHide: true, stdio: 'ignore', timeout: 7000,
        env: { ...process.env, HOMEHUB_ARCHIVE_PRIVATE_PATH: canonical } });
  } catch { throw new Error('The capture directory must grant access only to the current user and SYSTEM'); }
  return path.join(canonical, 'archive.capture');
}

const schema = {
  runtime: { type: 'string' }, mode: { type: 'string', default: 'native' },
  transport: { type: 'string', default: 'tcp' }, before: { type: 'string' }, at: { type: 'string' },
  seconds: { type: 'string', default: '15' }, speed: { type: 'string', default: '1' },
  'finite-window': { type: 'boolean', default: false },
  'open-end': { type: 'boolean', default: false }, stay: { type: 'boolean', default: false },
  'compare-mux': { type: 'boolean', default: false },
  'anchor-file': { type: 'string' },
  'private-capture-directory': { type: 'string' },
  'health-port': { type: 'string', default: '38737' }, 'single-reader': { type: 'boolean' },
};

async function main() {
  const { values } = parseArgs({ options: schema });
  if (!values.runtime || !process.env.CAMERA_GO2RTC_CONFIG || !values['single-reader']) {
    throw new Error('Provide --runtime, CAMERA_GO2RTC_CONFIG, and confirm exclusive access with --single-reader');
  }
  const healthPort = Number(values['health-port']);
  if (!Number.isInteger(healthPort) || healthPort < 1024 || healthPort > 65535) throw new Error('Invalid health port');
  const options = {
    mode: values.mode, transport: values.transport, before: oldestBefore(values.before),
    at: values.at === undefined ? 0 : Date.parse(values.at) / 1000,
    seconds: values.mode === 'rdt' ? 0 : Number(values.seconds), speed: Number(values.speed),
    finiteWindow: values['finite-window'], openEnd: values['open-end'], stay: values.stay, compareMux: values['compare-mux'],
    localAnchor: values['anchor-file'] !== undefined,
  };
  if (values['private-capture-directory']) {
    options.capture = await privateCapturePath(values['private-capture-directory']);
  }
  if (![options.at, options.before, options.seconds, options.speed].every(Number.isSafeInteger) ||
    options.seconds < 0 || options.seconds > 660) throw new Error('Invalid sample limits');
  const runtime = await verifyRuntime(path.resolve(values.runtime));
  process.env.CAMERA_ARCHIVE_LAB = '1';
  const mutex = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    mutex.once('error', () => reject(new Error('Another local archive diagnostic may be running')));
    mutex.listen(40942, '127.0.0.1', resolve);
  });
  try {
    await archiveIdle(healthPort);
    const inventory = await worker(runtime.binary, { operation: 'inventory' }, 10000);
    const candidates = Object.values(inventory).filter(camera => camera.model === 'isa.camera.hlc7' &&
      camera.lens === '0' && camera.recordings && camera.singleSource);
    if (candidates.length !== 1) throw new Error('Expected exactly one HLC7 primary camera in the configured inventory');
    const { did, model, host, lens } = candidates[0];
    const workerBudget = Math.max(220000, (options.seconds + 75) * 1000);
    const { localAnchor, ...report } = await worker(runtime.binary, {
      operation: 'archiveLab', did, model, host, lens, archiveLab: options,
    }, workerBudget);
    if (values['anchor-file'] && Number.isSafeInteger(localAnchor)) {
      await writeFile(values['anchor-file'], new Date(localAnchor * 1000).toISOString().replace('.000Z', 'Z') + '\n',
        { flag: 'wx', mode: 0o600 });
    }
    let idle = false;
    try {
      await archiveIdle(healthPort);
      idle = true;
    } catch { /* Report that the post-run idle observation failed. */ }
    console.log(JSON.stringify({ ...report, model, lens: Number(lens), workerSha256: runtime.sha256, managedArchiveIdleAfter: idle }));
    if (!report.closed || !idle || !['sampled', 'wall-budget-complete'].includes(report.result)) process.exitCode = 2;
  } finally {
    mutex.close();
  }
}

main().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid diagnostic arguments or worker response' : error.message);
  process.exitCode = 1;
});
