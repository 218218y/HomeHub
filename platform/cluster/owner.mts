import {
  clientKey,
  ControlPlane,
  isPublicKey,
  isUuid,
  productionDreamePilotDevice,
  projectOrigin,
} from './control-plane.mts';
import {
  definitionAdapter,
  definitionMutation,
  definitionPage,
  definitionReceipt,
  document,
} from './definition-contract.mts';
import {
  dreameKey,
  dreameOrigin,
  dreamePassScope,
  dreameReceipt,
  dreameScope,
  dreameSnapshot,
  reviewedDreame,
} from './dreame-sync.mts';
import { initialImportReceipt, reviewedInitialImport } from './initial-import.mts';
import { AuthRejected, NodeAuth } from './node-auth.mts';
import { reviewedJson } from './reviewed-json.mts';
import { homeSettings } from '../home-settings.mts';

export async function setupOwnerMfa(args: string[], input: unknown) {
  const [action, address, key, email, accountId, factorId] = args;
  if (
    !address ||
    !key ||
    !email ||
    !isUuid(accountId) ||
    (action === 'enroll-mfa'
      ? args.length !== 5
      : !['verify-mfa', 'cancel-mfa'].includes(action ?? '') || args.length !== 6 || !isUuid(factorId))
  ) {
    throw new Error(
      'Use cluster-owner enroll-mfa|verify-mfa|cancel-mfa PROJECT_URL PUBLISHABLE_KEY OWNER_EMAIL USER_UUID [FACTOR_UUID].',
    );
  }
  if (!Array.isArray(input) || input.length !== (action === 'verify-mfa' ? 2 : 1))
    throw new Error('Invalid owner credentials.');
  const [password, code] = input as unknown[];
  if (
    typeof password !== 'string' ||
    (action === 'verify-mfa' && (typeof code !== 'string' || !/^\d{6}$/.test(code)))
  ) {
    throw new Error('Invalid owner credentials or authenticator code.');
  }
  const auth = new NodeAuth(address, key);
  let activeToken: string | undefined;
  try {
    const session = await auth.signIn(email, password);
    activeToken = session.accessToken;
    if (session.actor !== accountId) throw new Error('The signed-in account does not match the selected user UUID.');
    if (action === 'enroll-mfa') return await auth.startOwnerMfa(session);
    if (!isUuid(factorId)) throw new Error('The factor UUID is required.');
    const verified = await auth.finishOwnerMfa(session, factorId, typeof code === 'string' ? code : null);
    if (verified) activeToken = verified;
    return { state: verified ? 'verified' : 'canceled', factorId };
  } catch (error) {
    if (error instanceof AuthRejected)
      throw new Error('Owner sign-in or authenticator operation was rejected.', { cause: error });
    throw error;
  } finally {
    if (activeToken) await auth.signOut(activeToken).catch(() => {});
  }
}

export async function manageOwner(args: string[], input: unknown) {
  if (['enroll-mfa', 'verify-mfa', 'cancel-mfa'].includes(args[0] ?? '')) return setupOwnerMfa(args, input);
  return performOwnerCommand(ownerCommand(args), input);
}

/** The checked words of one command. */
function ownerCommand(args: string[]) {
  const [action, address, home, key, email, target, proof, revision, permission] = args;
  const counts = new Map([
    ['list', 5],
    ['revoke', 6],
    ['approve', 7],
    ['import', 7],
    ['definitions-view', 6],
    ['definitions-apply', 7],
    ['dreame-view', 7],
    ['dreame-push', 7],
    ['dreame-writer', 9],
    ['dreame-pass-writer', 9],
    ['dreame-replica-writer', 9],
    ['dreame-lan-node', 8],
    ['dreame-cloud-pilot-node', 7],
    ['dreame-history-node', 8],
    ['lighting-review-queue', 5],
    ['lighting-review', 7],
    ['lighting-bind', 8],
    ['lighting-unbind', 7],
  ]);
  const count = counts.get(action ?? '');
  const binding = action === 'lighting-bind' || action === 'lighting-unbind';
  const dreame = action === 'dreame-view' || action === 'dreame-push';
  const dreameWriter =
    action === 'dreame-writer' || action === 'dreame-pass-writer' || action === 'dreame-replica-writer';
  const dreameLan = action === 'dreame-lan-node';
  const cloudPilot = action === 'dreame-cloud-pilot-node';
  const dreameHistory = action === 'dreame-history-node';
  const dreameOrder = action === 'dreame-history-order';
  const dreameNodes = args.slice(6);
  const orderedNodes = dreameNodes.length === 1 && dreameNodes[0] === 'clear' ? [] : dreameNodes;
  const editingOrder = action === 'lighting-order';
  const requestedOrder = args.slice(5);
  const order =
    requestedOrder.length === 0
      ? null
      : requestedOrder.length === 1 && requestedOrder[0] === 'clear'
        ? []
        : requestedOrder;
  const validOrder =
    order === null || (order.length <= 3 && order.every(isUuid) && new Set(order).size === order.length);
  const revisionNumber = revision !== undefined && /^[1-9]\d{0,15}$/.test(revision) ? Number(revision) : NaN;
  const validCount = dreameOrder
    ? dreameNodes.length >= 1 &&
      orderedNodes.length <= 8 &&
      orderedNodes.every(isUuid) &&
      new Set(orderedNodes).size === orderedNodes.length
    : editingOrder
      ? validOrder
      : args.length === count || (cloudPilot && args.length === 8 && isUuid(revision) && revision !== target);
  if (
    !validCount ||
    !address ||
    !isUuid(home) ||
    !key ||
    !email ||
    ((action === 'approve' || action === 'revoke') && !isUuid(target)) ||
    (action === 'approve' && !isPublicKey(proof)) ||
    ((action === 'import' || action === 'definitions-apply') &&
      (!target || !proof || !/^[a-f0-9]{64}$/i.test(proof))) ||
    (binding && (!isUuid(target) || !isUuid(proof))) ||
    (dreameWriter && (!isUuid(revision) || (permission !== 'allow' && permission !== 'revoke'))) ||
    (dreameLan && (!isUuid(target) || !isUuid(proof) || (revision !== 'allow' && revision !== 'revoke'))) ||
    (cloudPilot && (!isUuid(target) || (proof !== 'allow' && proof !== 'revoke'))) ||
    (dreameHistory &&
      (!isUuid(target) || !isUuid(proof) || !revision || !['controller', 'executor', 'revoke'].includes(revision))) ||
    (dreameOrder && !isUuid(target)) ||
    (action === 'lighting-bind' && !Number.isSafeInteger(revisionNumber)) ||
    (action === 'lighting-review' && (!isUuid(target) || (proof !== 'on' && proof !== 'off')))
  ) {
    throw new Error('Invalid cluster-owner command or arguments. See the installed cluster pilot guide.');
  }
  return {
    action,
    address,
    home,
    key,
    email,
    target,
    proof,
    revision,
    permission,
    binding,
    dreame,
    dreameWriter,
    dreameLan,
    cloudPilot,
    dreameHistory,
    dreameOrder,
    orderedNodes,
    editingOrder,
    order,
    revisionNumber,
  };
}
type OwnerCommand = ReturnType<typeof ownerCommand>;

async function performOwnerCommand(command: OwnerCommand, input: unknown) {
  const {
    action,
    address,
    home,
    key,
    email,
    target,
    proof,

    dreame,
    dreameWriter,
    cloudPilot,
    dreameHistory,
    dreameOrder,
  } = command;
  if (!Array.isArray(input) || input.length !== (action === 'approve' || dreame ? 3 : 2))
    throw new Error('Invalid owner credentials.');
  const [password, totp, code] = input as unknown[];
  if (typeof password !== 'string' || typeof totp !== 'string' || (action === 'approve' && !isUuid(code))) {
    throw new Error('Invalid owner credentials or pairing code.');
  }

  const scope = action === 'dreame-view' || dreameWriter ? dreameScope(address, home, target, proof) : null;
  const origin =
    dreame || dreameWriter || cloudPilot || dreameHistory || dreameOrder
      ? dreameOrigin(address)
      : projectOrigin(address);
  if (cloudPilot && origin !== homeSettings.cloudProject)
    throw new Error('The cloud pilot requires HomeHub Production');
  const publishableKey = clientKey(key);
  const seed =
    action === 'import' && target && proof ? await reviewedInitialImport(target, proof, { origin, home }) : null;
  const adapter = action === 'definitions-view' ? definitionAdapter(target) : null;
  let mutation;
  if (action === 'definitions-apply' && target && proof) {
    const reviewed = document(await reviewedJson(target, proof, 'Shared definitions', 128 * 1024), [
      'format',
      'origin',
      'home',
      'mutation',
    ]);
    if (reviewed.format !== 1 || reviewed.origin !== origin || reviewed.home !== home) {
      throw new Error('The reviewed definitions were prepared for a different home or project');
    }
    mutation = definitionMutation(reviewed.mutation);
  }
  const auth = new NodeAuth(origin, publishableKey);
  const syncKey = dreame ? dreameKey(code) : null;
  let activeToken: string | undefined;
  try {
    const staged = action === 'dreame-push' && syncKey ? await reviewedDreame(target, proof, syncKey) : null;
    if (staged && (staged.scope.origin !== origin || staged.scope.home !== home)) {
      throw new Error('The staged Dreame mutation was prepared for a different home or project');
    }
    const session = await auth.signIn(email, password);
    activeToken = session.accessToken;
    activeToken = await auth.verifyOwner(session, totp);
    const api = new ControlPlane({ origin, home, publishableKey, accessToken: activeToken });
    if (action === 'list') return await api.listNodes();
    if (command.editingOrder) return { nodeOrder: await api.lightingExecutorOrder(command.order) };
    if (seed) return initialImportReceipt(await api.publishInitialImport(seed));
    if (adapter)
      return { format: 1, origin, home, ...definitionPage(await api.readDefinitions(adapter, null), adapter, null) };
    if (mutation) return definitionReceipt(await api.mutateDefinitions(mutation));
    if (staged) return dreameReceipt(await api.mutateDreameShortcut(staged.scope, staged.mutation));
    if (scope && syncKey) return dreameSnapshot(await api.readDreameShortcuts(scope, null), scope, syncKey);
    return await changeHome(api, command, { scope, code });
  } catch (error) {
    if (error instanceof AuthRejected) throw new Error('Owner sign-in or MFA was rejected.', { cause: error });
    throw error;
  } finally {
    syncKey?.fill(0);
    if (activeToken) await auth.signOut(activeToken).catch(() => {});
  }
}

/** Changes who may do what in the home: a computer, a robot, or a lamp. */
async function changeHome(
  api: ControlPlane,
  {
    action,
    target,
    proof,
    revision,
    permission,
    binding,
    dreameWriter,
    dreameLan,
    cloudPilot,
    dreameHistory,
    dreameOrder,
    orderedNodes,
    revisionNumber,
  }: OwnerCommand,
  { scope, code }: { scope: ReturnType<typeof dreameScope> | null; code: unknown },
) {
  if (scope && dreameWriter && isUuid(revision)) {
    const allow = permission === 'allow';
    if (action !== 'dreame-pass-writer') await api.dreameWriter(scope, revision, allow);
    if (action !== 'dreame-writer') await api.dreameWriter(dreamePassScope(scope), revision, allow);
    return { device: scope.device, floor: scope.floor, nodeId: revision, canEdit: allow };
  }
  if (dreameLan && isUuid(target) && isUuid(proof)) {
    const allow = revision === 'allow';
    await api.dreameLanBind(target, proof, allow);
    return { device: target, nodeId: proof, canSimulateHandoff: allow };
  }
  if (cloudPilot && isUuid(target)) {
    const allow = proof === 'allow';
    const nodes = isUuid(revision) ? [target, revision] : [target];
    for (const node of nodes) await api.dreameLanBind(productionDreamePilotDevice, node, allow);
    return { simulation: true, nodes, allowed: allow };
  }
  if (dreameHistory && isUuid(target) && isUuid(proof) && revision) {
    await api.dreameHistoryBind(target, proof, revision);
    return { device: target, node: proof, capability: revision };
  }
  if (dreameOrder && isUuid(target)) {
    await api.dreameSetExecutorPriority(target, orderedNodes);
    return { device: target, nodeOrder: orderedNodes };
  }
  if (action === 'lighting-review-queue') return await api.lightingPowerReviewQueue();
  if (action === 'lighting-review' && isUuid(target)) {
    const reviewed = await api.reviewLightingPower(target, proof === 'on');
    if (!reviewed) throw new Error('The occurrence is unavailable for owner review.');
    return reviewed;
  }
  if (binding && isUuid(target) && isUuid(proof)) {
    const catalogRevision = action === 'lighting-bind' ? revisionNumber : null;
    await api.lightingPowerBinding(target, proof, catalogRevision);
    return { nodeId: target, deviceId: proof, catalogRevision };
  }
  if (action === 'revoke' && isUuid(target)) {
    await api.revoke(target);
    return { nodeId: target, revoked: true };
  }
  if (!isUuid(target) || !isUuid(code) || !isPublicKey(proof)) throw new Error('Invalid pairing proof.');
  await api.approve({ nodeId: target, publicKey: proof, code });
  return { nodeId: target, approved: true };
}
