import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function releaseSigner(root) {
  const options = { cwd: root, windowsHide: true };
  const { stdout } = await run('git', ['--exec-path'], options);
  const bundled = resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  const openssl =
    process.env.HOMEHUB_OPENSSL ||
    (await fs.access(bundled).then(
      () => bundled,
      () => 'openssl',
    ));
  await run(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=HomeHub Test Publisher',
      '-addext',
      'extendedKeyUsage=codeSigning',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    options,
  );
  const certificate = new X509Certificate(await fs.readFile(join(root, 'cert.pem')));
  return {
    pin: hash(certificate.raw),
    async sign(path, payload) {
      payload ??= 'homehub-release-v1\n' + hash(await fs.readFile(path)) + '\n';
      const input = 'hash-' + crypto.randomUUID() + '.txt';
      await fs.writeFile(join(root, input), payload);
      try {
        await run(
          openssl,
          [
            'cms',
            '-sign',
            '-binary',
            '-in',
            input,
            '-signer',
            'cert.pem',
            '-inkey',
            'key.pem',
            '-md',
            'sha256',
            '-outform',
            'DER',
            '-out',
            path + '.p7s',
          ],
          options,
        );
      } finally {
        await fs.unlink(join(root, input));
      }
    },
  };
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
