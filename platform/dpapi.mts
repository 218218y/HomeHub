import { execFile } from 'node:child_process';
import { join } from 'node:path';

export async function protect(
  operation: 'Protect' | 'Unprotect',
  input: Buffer,
  maxBuffer = 16384,
): Promise<Buffer<ArrayBuffer>> {
  if (!['Protect', 'Unprotect'].includes(operation)) throw new Error('Invalid DPAPI operation');
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Windows DPAPI is required');
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `try { $result = [Security.Cryptography.ProtectedData]::${operation}($inputBytes, $null, 'CurrentUser'); ` +
      '[Console]::Out.Write([Convert]::ToBase64String($result)) } finally { ' +
      '[Array]::Clear($inputBytes, 0, $inputBytes.Length); if ($result) { [Array]::Clear($result, 0, $result.Length) } }',
  ].join('; ');
  const encoded = Buffer.from(input.toString('base64'), 'ascii');
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        {
          encoding: 'buffer',
          windowsHide: true,
          timeout: 30000,
          maxBuffer,
        },
        (error, stdout, stderr) => {
          stderr.fill(0);
          if (error) {
            stdout.fill(0);
            reject(
              new Error(
                error.killed
                  ? 'The Windows DPAPI helper timed out'
                  : 'Windows DPAPI could not process the protected data',
              ),
            );
          } else resolve(stdout);
        },
      );
      child.stdin?.on('error', () => {
        child.kill(); // The callback handles the failure without exposing input or process output.
      });
      child.stdin?.end(encoded);
    });
    try {
      return Buffer.from(output.toString('ascii'), 'base64');
    } finally {
      output.fill(0);
    }
  } finally {
    encoded.fill(0);
  }
}
