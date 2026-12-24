import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { seal } from './integrity.mts';
import {
  buildSuites,
  requireRelativePages,
  sourceEvidence,
  testEvidence,
  updateCiEvidence,
} from './build-evidence.mts';

const [id, version, buildId, target, evidenceFile, validation] = process.argv.slice(2);
if (!id || !version || !buildId || !target || !evidenceFile) throw new Error('Incomplete build sealing arguments.');
const suites = buildSuites(id);
const registry: { go2rtc: { version: string }; apps: Record<string, { dataSchema?: number; gateway?: boolean }> } =
  JSON.parse(await readFile(new URL('../config/apps.json', import.meta.url), 'utf8'));
const dataSchema = registry.apps[id]?.dataSchema;
if (id !== 'platform' && (dataSchema === undefined || !Number.isSafeInteger(dataSchema) || dataSchema < 1))
  throw new Error('Missing component data schema');
const recorded = JSON.parse(await readFile(evidenceFile, 'utf8'));
const current = await sourceEvidence();
if (JSON.stringify(current) !== JSON.stringify(recorded)) {
  throw new Error('The build and verification must use the same source snapshot.');
}
const verification: Record<string, unknown> & { status: string } = {
  format: 1,
  runId: buildId,
  status: 'passed',
  suites,
  sourceSha256: current.sourceSha256,
  node: process.version,
  ...(process.env.GITHUB_RUN_ID && { ciRun: process.env.GITHUB_RUN_ID }),
};
if (validation === '--update-ci') {
  if (current.dirty) throw new Error('Update CI evidence requires an unmodified checkout.');
  verification.updateCi = await updateCiEvidence(join(target, 'update-ci.json'), current.commit);
} else if (id === 'platform' || id === 'camera') {
  verification.report = await testEvidence(join(target, 'test-results.json'), id);
}
const gateway = registry.apps[id]?.gateway === true;
if (gateway) await requireRelativePages(target);
await seal(target, {
  id,
  version,
  buildId,
  apiVersion: 1,
  builtAt: new Date().toISOString(),
  testsPassed: verification.status === 'passed',
  commit: current.commit,
  dirty: current.dirty,
  verification,
  ...(id === 'platform' && {
    platformActivation: 1,
    offlineComponentTrial: 1,
    encryptedBackups: 1,
    deviceTransfers: 1,
    clusterShadow: 1,
    clusterEnrollmentGuard: 1,
  }),
  ...(['climate', 'lighting'].includes(id) && { clusterObservation: 1, clusterSchedulePreview: 1 }),
  ...(id === 'lighting' && { clusterPowerPreflight: 1, clusterPowerWorker: 4 }),
  ...(id === 'camera' && { go2rtcVersion: registry.go2rtc.version }),
  ...(id !== 'platform' && { offlinePreflight: 1, gracefulStop: 1, dataSchema }),
  ...(id === 'dreame' && { voiceHold: 1 }),
  ...(gateway && { gatewayPath: 1 }),
});
