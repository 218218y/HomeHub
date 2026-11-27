import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';

const run = promisify(execFile);

test('Windows ZIP publisher trust rejects a missing signature, modified digest and an unpinned signer', {
  skip: process.platform !== 'win32', timeout: 40000,
}, async t => {
  const root = await testWorkspace(t, 'maintenance');
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const options = { cwd: root, windowsHide: true };
  const fixture = join(root, 'Fixture.cs');
  const exe = join(root, 'verify.exe');
  await fs.writeFile(fixture, `using System;
internal static class Fixture {
  private static int Main(string[] args) {
    try { DistributionTrust.Verify(args[0], args[1], args[2]); return 0; }
    catch (Exception failure) { Console.Error.WriteLine(failure.Message); return 1; }
  }
}`);
  const verifier = fileURLToPath(new URL('../windows/DistributionTrust.cs', import.meta.url));
  await run(compiler, ['/nologo', '/reference:System.Security.dll', '/out:' + exe, verifier, fixture], options);
  const { stdout } = await run('git', ['--exec-path'], options);
  const bundled = resolve(stdout.trim(), '../../../usr/bin/openssl.exe');
  const openssl = process.env.HOMEHUB_OPENSSL || await fs.access(bundled).then(() => bundled, () => 'openssl');
  await run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=HomeHub Test Publisher',
    '-addext', 'extendedKeyUsage=codeSigning', '-keyout', 'key.pem', '-out', 'cert.pem'], options);
  const cert = new X509Certificate(await fs.readFile(join(root, 'cert.pem')));
  const pin = createHash('sha256').update(cert.raw).digest('hex');
  const archive = join(root, 'fixture.zip');
  const digest = 'a'.repeat(64);
  const inspect = value => run(exe, [archive, value, root], options);
  const policy = join(root, 'release-publisher.sha256');
  await inspect(digest);
  await fs.writeFile(policy, pin);
  await assert.rejects(inspect(digest), /signature is missing/);
  await fs.writeFile(join(root, 'hash.txt'), digest + '\n');
  await run(openssl, ['cms', '-sign', '-binary', '-in', 'hash.txt', '-signer', 'cert.pem', '-inkey', 'key.pem', '-md', 'sha256',
    '-outform', 'DER', '-out', archive + '.p7s'], options);
  await inspect(digest);
  await assert.rejects(inspect('b'.repeat(64)), /does not match/);
  await fs.writeFile(policy, 'b'.repeat(64));
  await assert.rejects(inspect(digest), /does not match/);
  await fs.unlink(policy);
  await assert.rejects(inspect(digest), /Configure the trusted HomeHub publisher/);
});
