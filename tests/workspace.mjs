import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function testWorkspace(test, prefix, beforeRemove) {
  const root = fileURLToPath(new URL('../.test-state', import.meta.url));
  await fs.mkdir(root, { recursive: true });
  if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('Test workspace root must be a regular directory');
  const parent = await fs.realpath(root);
  const workspace = await fs.mkdtemp(join(parent, prefix + '-'));
  test.after(async () => {
    try {
      await beforeRemove?.();
    } finally {
      const actual = await fs.realpath(workspace);
      // eslint-disable-next-line no-unsafe-finally -- Never delete another folder, whatever failed before.
      if (actual !== workspace || dirname(actual) !== parent) throw new Error('Test workspace path changed');
      await fs.rm(actual, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  });
  return workspace;
}
