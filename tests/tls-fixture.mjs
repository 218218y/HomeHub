import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function testCertificate(directory, san = 'DNS:localhost') {
  // Git for Windows ships OpenSSL even when it is absent from PATH.
  const { stdout } = await run('git', ['--exec-path'], { windowsHide: true });
  const bundled = resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  const openssl =
    process.env.HOMEHUB_OPENSSL ||
    (await fs.access(bundled).then(
      () => bundled,
      () => 'openssl',
    ));
  await fs.mkdir(directory, { recursive: true });
  const cert = join(directory, 'lan-cert.pem');
  await run(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=' + san,
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-keyout',
      join(directory, 'lan-key.pem'),
      '-out',
      cert,
    ],
    { windowsHide: true },
  );
  return fs.readFile(cert);
}
