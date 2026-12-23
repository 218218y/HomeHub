import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { testWorkspace } from './workspace.mjs';
import { releaseSigner } from './release-signature-fixture.mjs';

const run = promisify(execFile);

test(
  'Windows publisher trust verifies ZIP and component manifests in their own signing domains',
  {
    skip: process.platform !== 'win32',
    timeout: 40000,
  },
  async t => {
    const root = await testWorkspace(t, 'maintenance');
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const options = { cwd: root, windowsHide: true };
    const fixture = join(root, 'Fixture.cs');
    const exe = join(root, 'verify.exe');
    await fs.writeFile(
      fixture,
      `using System;
internal static class Fixture {
  private static int Main(string[] args) {
    try {
      if (args.Length == 4) DistributionTrust.VerifyRelease(args[0], args[1], args[2], null);
      else DistributionTrust.Verify(args[0], args[1], args[2]);
      return 0;
    }
    catch (Exception failure) { Console.Error.WriteLine(failure.Message); return 1; }
  }
}`,
    );
    const verifier = fileURLToPath(new URL('../windows/DistributionTrust.cs', import.meta.url));
    await run(compiler, ['/nologo', '/reference:System.Security.dll', '/out:' + exe, verifier, fixture], options);
    const { pin, sign } = await releaseSigner(root);
    const archive = join(root, 'fixture.zip');
    const digest = 'a'.repeat(64);
    const inspect = value => run(exe, [archive, value, root], options);
    const policy = join(root, 'release-publisher.sha256');
    await inspect(digest);
    await fs.writeFile(policy, pin);
    await assert.rejects(inspect(digest), /signature is missing/);
    await sign(archive, digest + '\n');
    await inspect(digest);
    await assert.rejects(inspect('b'.repeat(64)), /does not match/);
    await fs.writeFile(policy, 'b'.repeat(64));
    await assert.rejects(inspect(digest), /does not match/);
    await fs.unlink(policy);
    await assert.rejects(inspect(digest), /Configure the trusted HomeHub publisher/);
    const component = join(root, 'release.json');
    const checkComponent = value => run(exe, [component, value, root, 'release'], options);
    await checkComponent(digest);
    await fs.writeFile(join(root, 'release-production'), '1');
    await assert.rejects(checkComponent(digest), /Configure the trusted HomeHub publisher/);
    await fs.writeFile(policy, pin);
    await assert.rejects(checkComponent(digest), /signature is missing/);
    await fs.copyFile(archive + '.p7s', component + '.p7s');
    await assert.rejects(checkComponent(digest), /does not match/);
    await sign(component, 'homehub-release-v1\n' + digest + '\n');
    await checkComponent(digest);
    await assert.rejects(checkComponent('b'.repeat(64)), /does not match/);
    const rotated = join(root, 'rotation');
    await fs.mkdir(rotated);
    const successor = await releaseSigner(rotated);
    await fs.writeFile(policy, pin + '\r\n' + successor.pin + '\r\n');
    await checkComponent(digest);
    await successor.sign(component, 'homehub-release-v1\n' + digest + '\n');
    await checkComponent(digest);
    await fs.writeFile(policy, pin);
    await assert.rejects(checkComponent(digest), /does not match/);
    await fs.writeFile(policy, successor.pin);
    const common = fileURLToPath(new URL('../scripts/Common.ps1', import.meta.url));
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await run(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; . $env:HOMEHUB_TEST_COMMON; ConfirmHomeHubPublisher $env:HOMEHUB_TEST_MANIFEST $env:HOMEHUB_TEST_DIGEST",
      ],
      {
        ...options,
        env: {
          ...process.env,
          HOMEHUB_DATA: root,
          HOMEHUB_TEST_COMMON: common,
          HOMEHUB_TEST_MANIFEST: component,
          HOMEHUB_TEST_DIGEST: digest,
        },
      },
    );
  },
);
