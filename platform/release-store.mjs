// @ts-check
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { codeDir, exists } from './paths.mjs';
import { trustedRelease as verifyRelease } from './release-trust.mjs';
import { recoverDirectory, replaceDirectory } from './directory-replacement.mjs';
import { rejected } from './operation-coordinator.mts';

/** @type {(left: unknown, right: unknown) => boolean} */
const sameRelease = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** @param {string} id @param {string} source @param {string} failure */
async function sourceRelease(id, source, failure) {
  try {
    return await verifyRelease(source, id);
  } catch (error) {
    if (error instanceof Error && 'expose' in error && error.expose) throw error;
    throw rejected(failure);
  }
}

/** @param {string} id @param {string} source */
export async function copyRelease(id, source) {
  const record = await sourceRelease(id, source, 'Package integrity verification failed');
  const destination = codeDir(id, record.buildId);
  const matches = async (/** @type {string} */ path) => sameRelease(await verifyRelease(path, id), record);
  await recoverDirectory(destination, matches);
  if (!(await exists(destination))) {
    const stage = destination + '.stage-' + crypto.randomUUID().replaceAll('-', '');
    await fs.mkdir(dirname(stage), { recursive: true });
    try {
      await fs.cp(source, stage, { recursive: true, errorOnExist: true, force: false });
      if (!(await matches(stage))) throw rejected('The package changed while being copied.');
      await fs.rename(stage, destination);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
  const installed = await verifyRelease(destination, id);
  if (!sameRelease(installed, record)) throw rejected('Build ID already belongs to a different package');
  return installed;
}

/** @param {string} id @param {string} buildId @param {string} source @param {() => Promise<unknown>} stopComponent */
export async function repairRelease(id, buildId, source, stopComponent) {
  const record = await sourceRelease(id, source, 'Repair package integrity verification failed');
  if (buildId !== record.buildId) throw rejected('Repair requires the package for the active build ID');
  const destination = codeDir(id, buildId);
  const matches = async (/** @type {string} */ path) => sameRelease(await verifyRelease(path, id), record);
  await recoverDirectory(destination, matches);
  const installed = await verifyRelease(destination, id).catch(() => null);
  if (installed) {
    if (!sameRelease(installed, record)) throw rejected('Build ID already belongs to a different package');
    return { repaired: false, record };
  }
  const scratch = join(dirname(destination), '.repair-' + crypto.randomUUID().replaceAll('-', ''));
  await fs.mkdir(dirname(destination), { recursive: true });
  try {
    await fs.cp(source, scratch, { recursive: true, errorOnExist: true, force: false });
    if (!(await matches(scratch))) throw rejected('Repair package changed during staging');
    await stopComponent();
    await replaceDirectory(destination, scratch);
    return { repaired: true, record };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
