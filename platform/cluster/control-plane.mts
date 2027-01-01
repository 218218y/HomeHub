import type { Adapter, CatalogMutation } from './catalog.mts';
import type { DefinitionMutation } from './definition-contract.mts';
import type { initialImport } from './initial-import.mts';
import type { DreameMutation, DreameScope } from './dreame-sync.mts';
import type { LanTransition } from './dreame-lan.mts';
import { homeSettings } from '../home-settings.mts';
import { localAuthorityHost, projectOrigin, projectRequest } from './project-transport.mts';
import { isRecord } from '../record.mts';

export { projectOrigin };

export const protocol = 1;

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
export const isPublicKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const jwtPattern = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/;

export function tokenClaims(token: string): Record<string, unknown> | null {
  const encoded = jwtPattern.exec(token)?.[2];
  if (!encoded) return null;
  try {
    return jsonObject(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
  } catch {
    return null;
  }
}

export function clientKey(value: unknown): string {
  if (typeof value === 'string' && value.length <= 4096) {
    if (/^sb_publishable_[\w-]+$/.test(value)) return value;
    if (tokenClaims(value)?.role === 'anon') return value;
  }
  throw new Error('A publishable or legacy anon key is required');
}

export function jsonObject(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new Error('Expected a cluster JSON object');
}

export type NodeKey = { nodeId: string; publicKey: string };
export type PairingProof = NodeKey & { code: string };

export function pairingProof(value: unknown): PairingProof {
  const { nodeId, publicKey, code } = jsonObject(value);
  if (!isUuid(nodeId) || !isPublicKey(publicKey) || !isUuid(code)) throw new Error('Invalid cluster pairing proof');
  return { nodeId, publicKey, code };
}

export async function boundedJson(response: Response, limit = 384 * 1024): Promise<unknown> {
  if (!response.body) throw new Error('Missing cluster response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('Cluster response exceeded its size limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class ControlPlane {
  readonly origin: string;
  readonly home: string;
  #headers: Headers;

  constructor(config: unknown) {
    const { origin, home, publishableKey, accessToken } = jsonObject(config);
    this.origin = projectOrigin(origin);
    if (!isUuid(home)) throw new Error('Invalid cluster home ID');
    this.home = home;
    if (typeof accessToken !== 'string' || accessToken.length > 8192) {
      throw new Error('A Supabase Auth access token is required');
    }
    // This input check avoids accepting a server key in the user-token field. The API validates the signature.
    const claims = tokenClaims(accessToken);
    if (claims?.role !== 'authenticated' || !isUuid(claims.sub))
      throw new Error('A Supabase Auth access token is required');
    this.#headers = new Headers({
      apikey: clientKey(publishableKey),
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    });
  }

  async #rpc(name: string, parameters: Record<string, unknown>, expectJson = false, limit?: number): Promise<unknown> {
    const response = await projectRequest(this.origin, `/rest/v1/rpc/homehub_${name}`, {
      method: 'POST',
      headers: this.#headers,
      body: JSON.stringify({ p_home: this.home, p_protocol: protocol, ...parameters }),
    });
    if (response.ok && expectJson) return boundedJson(response, limit);
    await response.body?.cancel();
    if (!response.ok)
      throw Object.assign(new Error(`Cluster RPC failed (${response.status})`), { status: response.status });
  }

  async pair(proof: PairingProof) {
    await this.#rpc('request_pairing', { p_node: proof.nodeId, p_key: proof.publicKey, p_code: proof.code });
  }

  cameraPresentation() {
    return this.#rpc('camera_presentation_read', {}, true, 768 * 1024);
  }

  changeCameraPresentation(
    id: string,
    value: { alias: string; room: string },
    expected: number,
    mutation: string,
    previous: string | null,
  ) {
    return this.#rpc(
      'camera_presentation_mutate',
      {
        p_id: id,
        p_alias: value.alias,
        p_room: value.room,
        p_expected: expected,
        p_mutation: mutation,
        p_previous: previous,
      },
      true,
    );
  }

  homeRules() {
    return this.#rpc('rules_read', {}, true, 1024 * 1024);
  }

  /** What the rules did lately. */
  homeRuleRuns() {
    return this.#rpc('rules_runs', {}, true, 1024 * 1024);
  }

  /** Without a value the rule is deleted. */
  changeHomeRule(id: string, value: unknown, expected: number) {
    return this.#rpc('rules_change', { p_id: id, p_value: value, p_expected: expected }, true, 32768);
  }

  /** The occurrence is written as the clock on the wall shows it. */
  claimHomeRule(id: string, revision: number, occurrence: string, permit: string, state: string) {
    return this.#rpc(
      'rules_claim',
      { p_id: id, p_revision: revision, p_occurrence: occurrence, p_permit: permit, p_state: state },
      true,
      1024,
    );
  }

  finishHomeRule(permit: string, outcomes: readonly string[]) {
    return this.#rpc('rules_finish', { p_permit: permit, p_outcomes: outcomes }, true, 1024);
  }

  cameraAngles() {
    return this.#rpc('camera_angles_read', {}, true, 1024 * 1024);
  }

  changeCameraAngles(id: string, angles: unknown, expected: number, mutation: string, previous: string | null) {
    return this.#rpc(
      'camera_angles_mutate',
      { p_id: id, p_angles: angles, p_expected: expected, p_mutation: mutation, p_previous: previous },
      true,
    );
  }

  dreameDefaultDevice() {
    return this.#rpc('dreame_default_device_read', {}, true, 1024);
  }

  changeDreameDefaultDevice(device: string | null, expected: number, mutation: string, previous: string | null) {
    return this.#rpc(
      'dreame_default_device_mutate',
      { p_device: device, p_expected: expected, p_mutation: mutation, p_previous: previous },
      true,
      1024,
    );
  }

  dreameAliases() {
    return this.#rpc('dreame_alias_read', {}, true, 4 * 1024 * 1024);
  }

  dreameCleaningDefaults() {
    return this.#rpc('dreame_cleaning_defaults_read', {}, true, 65536);
  }

  climateTimers() {
    return this.#rpc('climate_timers_read', {}, true, 128 * 1024);
  }

  changeClimateTimer(key: string, value: unknown, expected: number, mutation: string, previous: string | null) {
    return this.#rpc(
      'climate_timers_mutate',
      { p_key: key, p_value: value, p_expected: expected, p_mutation: mutation, p_previous: previous },
      true,
      1024,
    );
  }

  /** Adds lines to the log of the switches and answers the lines after the given one. */
  syncSwitcherLog(after: number, events: readonly unknown[]) {
    return this.#rpc('switcher_log_sync', { p_after: after, p_events: events }, true, 1024 * 1024);
  }

  householdSchedules(adapter: 'climate' | 'lighting') {
    return this.#rpc('household_schedule_read', { p_adapter: adapter }, true, 512 * 1024);
  }

  changeHouseholdSchedule(
    adapter: 'climate' | 'lighting',
    id: string,
    value: unknown,
    expected: number,
    editId: string,
    prior: string | null,
  ) {
    return this.#rpc(
      'household_schedule_mutate',
      { p_adapter: adapter, p_id: id, p_value: value, p_expected: expected, p_mutation: editId, p_previous: prior },
      true,
      32768,
    );
  }

  claimHouseholdSchedule(
    adapter: 'climate' | 'lighting',
    device: string,
    revision: number,
    stamp: number,
    action: unknown,
  ) {
    return this.#rpc(
      'household_schedule_claim',
      { p_adapter: adapter, p_vendor: device, p_revision: revision, p_stamp: stamp, p_action: action },
      true,
      1024,
    );
  }

  /** What became of the shared schedules since this moment, whichever computer carried them out. */
  householdScheduleResults(since: number) {
    return this.#rpc('household_schedule_results', { p_since: since / 1000 }, true, 512 * 1024);
  }

  finishHouseholdSchedule(permit: string, outcome: string) {
    return this.#rpc('household_schedule_finish', { p_permit: permit, p_outcome: outcome });
  }

  changeDreameCleaningDefaults(
    device: string,
    value: unknown,
    expected: number,
    mutation: string,
    previous: string | null,
  ) {
    return this.#rpc(
      'dreame_cleaning_defaults_mutate',
      { p_device: device, p_value: value, p_expected: expected, p_mutation: mutation, p_previous: previous },
      true,
      4096,
    );
  }

  changeDreameAlias(
    device: string,
    shortcut: number,
    value: unknown,
    expected: number,
    mutation: string,
    previous: string | null,
  ) {
    return this.#rpc(
      'dreame_alias_mutate',
      {
        p_device: device,
        p_shortcut: shortcut,
        p_value: value,
        p_expected: expected,
        p_mutation: mutation,
        p_previous: previous,
      },
      true,
      4096,
    );
  }

  aircareSchedules() {
    return this.#rpc('aircare_schedule_read_v3', {}, true, 512 * 1024).catch(error => {
      if (error?.status !== 404) throw error;
      return this.#rpc('aircare_schedule_read_v2', {}, true, 512 * 1024);
    });
  }

  changeAircareSchedule(
    id: string,
    value: unknown,
    expected: number,
    mutation: string,
    previous: string | null,
    dated = false,
  ) {
    return this.#rpc(
      dated ? 'aircare_schedule_mutate_v3' : 'aircare_schedule_mutate_v2',
      { p_id: id, p_value: value, p_expected: expected, p_mutation: mutation, p_previous: previous },
      true,
      4096,
    );
  }

  claimAircareSchedule(id: string, revision: number, device: string, model: string) {
    return this.#rpc(
      'aircare_schedule_claim_v2',
      { p_id: id, p_revision: revision, p_device: device, p_model: model },
      true,
      4096,
    );
  }

  finishAircareSchedule(permit: string, outcome: string) {
    return this.#rpc('aircare_schedule_finish', { p_permit: permit, p_outcome: outcome });
  }

  async approve(proof: PairingProof) {
    await this.#rpc('approve_node', { p_node: proof.nodeId, p_key: proof.publicKey, p_code: proof.code });
  }

  async revoke(nodeId: string) {
    if (!isUuid(nodeId)) throw new Error('Invalid cluster node ID');
    await this.#rpc('revoke_node', { p_node: nodeId });
  }

  async contact(nodeId: string) {
    if (!isUuid(nodeId)) throw new Error('Invalid cluster node ID');
    const receipt = jsonObject(await this.#rpc('contact', { p_node: nodeId }, true));
    if (
      receipt.nodeId !== nodeId ||
      receipt.protocol !== protocol ||
      typeof receipt.lastSeen !== 'string' ||
      !Number.isFinite(Date.parse(receipt.lastSeen))
    ) {
      throw new Error('Invalid cluster contact receipt');
    }
    return { nodeId, lastSeen: receipt.lastSeen, protocol };
  }

  async listNodes() {
    const rows = await this.#rpc('list_nodes', {}, true);
    if (!Array.isArray(rows)) throw new Error('Invalid cluster node list');
    return rows.map((row: unknown) => {
      const { nodeId, publicKey, lastSeen, state } = jsonObject(row);
      if (
        !isUuid(nodeId) ||
        !isPublicKey(publicKey) ||
        !(lastSeen === null || (typeof lastSeen === 'string' && Number.isFinite(Date.parse(lastSeen)))) ||
        (state !== 'pending' && state !== 'expired' && state !== 'approved' && state !== 'revoked')
      ) {
        throw new Error('Invalid cluster node record');
      }
      return { nodeId, publicKey, lastSeen, state };
    });
  }

  readCatalog(after: number | null) {
    return this.#rpc('catalog_read', { p_after: after }, true);
  }

  mutateCatalog(mutation: CatalogMutation) {
    return this.#rpc(
      'catalog_mutate',
      {
        p_mutation: mutation.mutationId,
        p_id: mutation.id,
        p_expected: mutation.expectedRevision,
        p_value: mutation.value,
      },
      true,
    );
  }

  readDefinitions(adapter: Adapter, after: number | null) {
    return this.#rpc('definitions_read', { p_adapter: adapter, p_after: after }, true);
  }

  mutateDefinitions(mutation: DefinitionMutation) {
    return this.#rpc(
      'definitions_mutate',
      {
        p_adapter: mutation.adapter,
        p_mutation: mutation.mutationId,
        p_expected: mutation.expectedRevision,
        p_changes: mutation.changes,
      },
      true,
    );
  }

  readDreameShortcuts(scope: DreameScope, after: number | null) {
    if (scope.origin !== this.origin || scope.home !== this.home)
      throw new Error('Dreame shortcut destination changed');
    return this.#rpc('dreame_shortcuts_read', { p_device: scope.device, p_floor: scope.floor, p_after: after }, true);
  }

  mutateDreameShortcut(scope: DreameScope, mutation: DreameMutation) {
    if (scope.origin !== this.origin || scope.home !== this.home)
      throw new Error('Dreame shortcut destination changed');
    return this.#rpc(
      'dreame_shortcut_mutate',
      {
        p_device: scope.device,
        p_floor: scope.floor,
        p_shortcut: mutation.id,
        p_mutation: mutation.mutationId,
        p_expected: mutation.expectedRevision,
        p_value: mutation.value,
      },
      true,
    );
  }

  async dreameWriter(scope: DreameScope, nodeId: string, allow: boolean) {
    if (scope.origin !== this.origin || scope.home !== this.home || !isUuid(nodeId))
      throw new Error('Invalid Dreame writer binding');
    await this.#rpc('dreame_writer', { p_device: scope.device, p_floor: scope.floor, p_node: nodeId, p_allow: allow });
  }

  async dreameLanBind(device: string, nodeId: string, allow: boolean) {
    this.#requireDreameRunTarget(device);
    if (!isUuid(nodeId)) throw new Error('Invalid Dreame node ID');
    await this.#rpc('dreame_lan_bind', { p_device: device, p_node: nodeId, p_allow: allow });
  }

  dreameLanRun(device: string, transition: LanTransition) {
    this.#requireDreameRunTarget(device);
    return this.#rpc(
      'dreame_lan_run',
      {
        p_device: device,
        p_run: transition.runId ?? null,
        p_op: transition.operation,
        p_epoch: transition.epoch ?? null,
        p_version: transition.version ?? null,
        p_total: transition.total ?? null,
        p_checkpoint: transition.checkpoint ?? null,
        p_permit: transition.permit ?? null,
        p_evidence: transition.evidence ?? null,
      },
      true,
    );
  }

  async dreameHistoryBind(device: string, node: string, capability: string) {
    this.#requireDreameHistoryTarget(device);
    if (!isUuid(node) || !['controller', 'executor', 'revoke'].includes(capability))
      throw new Error('Invalid Dreame history binding');
    await this.#rpc('dreame_history_bind', { p_device: device, p_node: node, p_capability: capability });
  }

  dreameActiveRun(device: string) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_history_run',
      {
        p_device: device,
        p_run: null,
        p_op: 'read',
        p_epoch: null,
        p_version: null,
        p_total: null,
        p_checkpoint: null,
        p_executor: null,
        p_permit: null,
        p_event: null,
      },
      true,
    );
  }

  async dreameSetExecutorPriority(device: string, nodes: string[]) {
    this.#requireDreameHistoryTarget(device);
    if (nodes.length > 8 || !nodes.every(isUuid) || new Set(nodes).size !== nodes.length)
      throw new Error('Invalid Dreame executor order');
    await this.#rpc('dreame_set_executor_priority', { p_device: device, p_nodes: nodes });
  }

  dreameClaimManualControl(device: string, request: string) {
    this.#requireDreameHistoryTarget(device);
    if (!isUuid(request)) throw new Error('Invalid Dreame manual command ID');
    return this.#rpc('dreame_claim_manual_control', { p_device: device, p_request: request }, true);
  }

  dreameAdmitManual(device: string, request: string, action: string) {
    this.#requireDreameHistoryTarget(device);
    if (!isUuid(request) || !/^[a-zA-Z]{1,40}$/.test(action)) throw new Error('Invalid Dreame manual admission');
    return this.#rpc('dreame_admit_manual', { p_device: device, p_request: request, p_action: action }, true);
  }

  async dreameFinishManualControl(device: string, request: string) {
    this.#requireDreameHistoryTarget(device);
    if (!isUuid(request)) throw new Error('Invalid Dreame manual command ID');
    const reply = await this.#rpc('dreame_finish_manual_control', { p_device: device, p_request: request }, true);
    if (typeof reply !== 'boolean') throw new Error('Invalid Dreame completion acknowledgment');
    return reply;
  }

  dreameRunningControl(device: string, operation: 'enqueue' | 'take' | 'finish', request?: string, value?: string) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_running_control',
      { p_device: device, p_op: operation, p_request: request ?? null, p_value: value ?? null },
      true,
    );
  }

  dreameControlIntent(
    device: string,
    run: string,
    operation: 'enqueue' | 'take' | 'finish' | 'readback' | 'confirm_readback',
    request?: string,
    value?: string,
  ) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_control_intent',
      { p_device: device, p_run: run, p_op: operation, p_request: request ?? null, p_value: value ?? null },
      true,
    );
  }

  dreameRecordStageIntent(
    device: string,
    run: { runId: string; epoch: number; version: number },
    permit: string,
    generation: string,
    digest: string,
    intent: unknown,
  ) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_record_stage_intent',
      {
        p_device: device,
        p_run: run.runId,
        p_epoch: run.epoch,
        p_version: run.version,
        p_permit: permit,
        p_generation: generation,
        p_digest: digest,
        p_intent: intent,
      },
      true,
    );
  }

  dreameStageObservation(
    device: string,
    run: { runId: string; epoch: number; version: number },
    permit: string,
    generation: string,
    digest: string,
    observation: { witness: unknown; stationRequired: boolean } | { endEvent: string },
  ) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_stage_observation',
      {
        p_device: device,
        p_run: run.runId,
        p_epoch: run.epoch,
        p_version: run.version,
        p_permit: permit,
        p_generation: generation,
        p_intent_digest: digest,
        p_witness: 'witness' in observation ? observation.witness : null,
        p_station_required: 'stationRequired' in observation ? observation.stationRequired : null,
        p_end_event: 'endEvent' in observation ? observation.endEvent : null,
      },
      true,
    );
  }

  dreameStationProgress(
    device: string,
    run: { runId: string; epoch: number; version: number },
    permit: string,
    generation: string,
    digest: string,
    event: string,
    verified: boolean,
  ) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_station_progress',
      {
        p_device: device,
        p_run: run.runId,
        p_epoch: run.epoch,
        p_version: run.version,
        p_permit: permit,
        p_generation: generation,
        p_digest: digest,
        p_event: event,
        p_verified: verified,
      },
      true,
    );
  }

  async dreameExtendedExecutor(device: string) {
    this.#requireDreameHistoryTarget(device);
    const reply = await this.#rpc('dreame_extended_executor', { p_device: device }, true);
    if (reply !== null && !isUuid(reply)) throw new Error('Invalid Dreame executor preference');
    return reply;
  }

  async dreameReadyExtendedExecutor(device: string) {
    this.#requireDreameHistoryTarget(device);
    const reply = await this.#rpc('dreame_ready_extended_executor', { p_device: device }, true);
    if (reply !== null && !isUuid(reply)) throw new Error('Invalid Dreame executor readiness');
    return reply;
  }

  async dreameMapHoldExecutor(device: string) {
    this.#requireDreameHistoryTarget(device);
    const reply = await this.#rpc('dreame_map_hold_executor', { p_device: device }, true);
    if (reply !== null && !isUuid(reply)) throw new Error('Invalid Dreame map executor readiness');
    return reply;
  }

  dreameSetLocalAuthority(device: string, request: string, enable: boolean) {
    if (!isUuid(device) || !isUuid(request)) throw new Error('Invalid Dreame local authority');
    return this.#rpc('dreame_set_local_authority', { p_device: device, p_request: request, p_enable: enable }, true);
  }

  dreameStopDispatch(
    device: string,
    run: { runId: string; epoch: number; version: number },
    generation: string,
    operation: 'reserve' | 'commit' | 'commit_status' | 'finish' | 'observe_idle' | 'release_unsent',
    permit?: string,
  ) {
    this.#requireDreameHistoryTarget(device);
    return this.#rpc(
      'dreame_stop_dispatch',
      {
        p_device: device,
        p_run: run.runId,
        p_epoch: run.epoch,
        p_version: run.version,
        p_generation: generation,
        p_op: operation,
        p_permit: permit ?? null,
      },
      true,
    );
  }

  dreameHistoryRun(device: string, transition: import('./dreame-history-run.mts').HistoryTransition) {
    this.#requireDreameHistoryTarget(device);
    if (transition.operation === 'requeue_unstarted') {
      return this.#rpc(
        'dreame_requeue_unstarted',
        {
          p_device: device,
          p_run: transition.runId,
          p_epoch: transition.epoch,
          p_version: transition.version,
          p_generation: transition.generation,
        },
        true,
      );
    }
    if (transition.operation === 'observe_late_completion') {
      return this.#rpc(
        'dreame_observe_late_completion',
        {
          p_device: device,
          p_run: transition.runId,
          p_epoch: transition.epoch,
          p_version: transition.version,
          p_permit: transition.permit,
          p_event: transition.event,
        },
        true,
      );
    }
    return this.#rpc(
      'dreame_history_run_v2',
      {
        p_device: device,
        p_run: transition.runId ?? null,
        p_op: transition.operation,
        p_epoch: transition.epoch ?? null,
        p_version: transition.version ?? null,
        p_total: transition.total ?? null,
        p_checkpoint: transition.checkpoint ?? null,
        p_executor: transition.executor ?? null,
        p_permit: transition.permit ?? null,
        p_event: transition.event ?? null,
        p_generation: transition.generation ?? null,
        p_recovery: transition.mapSignature ? { mapSignature: transition.mapSignature } : (transition.recovery ?? null),
      },
      true,
    );
  }

  #requireDreameHistoryTarget(device: string) {
    if (this.origin !== homeSettings.cloudProject || !isUuid(device) || device[14] !== '5') {
      throw new Error('Dreame history run target is unavailable on this project');
    }
  }

  #requireDreameRunTarget(device: string) {
    if (!localAuthorityHost.test(new URL(this.origin).hostname) || !isUuid(device))
      throw new Error('Dreame run target is unavailable on this project');
  }

  publishInitialImport(config: ReturnType<typeof initialImport>) {
    if (config.origin !== this.origin || config.home !== this.home)
      throw new Error('Initial import destination changed');
    return this.#rpc(
      'initial_import',
      { p_import: config.importId, p_devices: config.devices, p_climate: config.climate, p_lighting: config.lighting },
      true,
    );
  }

  readShadow(nodeId: string, known: { catalog: number; climate: number; lighting: number } | null) {
    if (!isUuid(nodeId)) throw new Error('Invalid cluster node ID');
    return this.#rpc('shadow_snapshot', { p_node: nodeId, p_known: known }, true, 768 * 1024);
  }

  syncHeads(nodeId: string) {
    if (!isUuid(nodeId)) throw new Error('Invalid cluster node ID');
    return this.#rpc('sync_heads', { p_node: nodeId }, true, 8192);
  }
}
