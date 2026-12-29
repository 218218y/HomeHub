import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function findOpenssl() {
  // Git for Windows ships OpenSSL even when it is absent from PATH.
  const { stdout } = await run('git', ['--exec-path'], { windowsHide: true });
  const bundled = resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  return (
    process.env.HOMEHUB_OPENSSL ||
    (await fs.access(bundled).then(
      () => bundled,
      () => 'openssl',
    ))
  );
}

export async function testCertificate(directory, san = 'DNS:localhost') {
  const openssl = await findOpenssl();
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

/** A root, an intermediate and a server certificate, as an ACME client saves them. */
export async function issueTestCertificateChain(dir, host) {
  const openssl = await findOpenssl();
  await fs.mkdir(dir, { recursive: true });
  const command = args => run(openssl, args, { cwd: dir, windowsHide: true });
  await command([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '3',
    '-subj',
    '/CN=Test Root',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',
    'root.key',
    '-out',
    'root.pem',
  ]);
  await command([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=Test Intermediate',
    '-keyout',
    'intermediate.key',
    '-out',
    'intermediate.csr',
  ]);
  await fs.writeFile(
    join(dir, 'intermediate.ext'),
    'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n',
  );
  await command([
    'x509',
    '-req',
    '-in',
    'intermediate.csr',
    '-CA',
    'root.pem',
    '-CAkey',
    'root.key',
    '-CAcreateserial',
    '-days',
    '2',
    '-extfile',
    'intermediate.ext',
    '-out',
    'intermediate.pem',
  ]);
  await command([
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=' + host,
    '-keyout',
    host + '-key.pem',
    '-out',
    'leaf.csr',
  ]);
  await fs.writeFile(
    join(dir, 'leaf.ext'),
    'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:' + host + '\nextendedKeyUsage=serverAuth\n',
  );
  await command([
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'intermediate.pem',
    '-CAkey',
    'intermediate.key',
    '-CAcreateserial',
    '-days',
    '3',
    '-extfile',
    'leaf.ext',
    '-out',
    'leaf.pem',
  ]);
  const [leaf, intermediate, root] = await Promise.all(
    ['leaf.pem', 'intermediate.pem', 'root.pem'].map(name => fs.readFile(join(dir, name))),
  );
  const chain = Buffer.concat([leaf, intermediate]);
  const certificatePath = join(dir, host + '-chain.pem');
  await fs.writeFile(certificatePath, chain);
  return { certificatePath, keyPath: join(dir, host + '-key.pem'), chain, leaf, intermediate, root };
}
