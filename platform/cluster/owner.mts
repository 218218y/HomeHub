import { clientKey, ControlPlane, isPublicKey, isUuid, projectOrigin } from './control-plane.mts';
import { initialImportReceipt, reviewedInitialImport } from './initial-import.mts';
import { AuthRejected, NodeAuth } from './node-auth.mts';

export async function setupOwnerMfa(args: string[], input: unknown) {
  const [action, address, key, email, accountId, factorId] = args;
  if (!address || !key || !email || !isUuid(accountId) ||
      (action === 'enroll-mfa' ? args.length !== 5 :
        !['verify-mfa', 'cancel-mfa'].includes(action ?? '') || args.length !== 6 || !isUuid(factorId))) {
    throw new Error('Use cluster-owner enroll-mfa|verify-mfa|cancel-mfa PROJECT_URL PUBLISHABLE_KEY OWNER_EMAIL USER_UUID [FACTOR_UUID].');
  }
  if (!Array.isArray(input) || input.length !== (action === 'verify-mfa' ? 2 : 1)) throw new Error('Invalid owner credentials.');
  const [password, code] = input as unknown[];
  if (typeof password !== 'string' || (action === 'verify-mfa' && (typeof code !== 'string' || !/^\d{6}$/.test(code)))) {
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
    if (error instanceof AuthRejected) throw new Error('Owner sign-in or authenticator operation was rejected.');
    throw error;
  } finally {
    if (activeToken) await auth.signOut(activeToken).catch(() => {});
  }
}

export async function manageOwner(args: string[], input: unknown) {
  if (['enroll-mfa', 'verify-mfa', 'cancel-mfa'].includes(args[0] ?? '')) return setupOwnerMfa(args, input);
  const [action, address, home, key, email, target, proof, revision] = args;
  const counts = new Map([
    ['list', 5], ['revoke', 6], ['approve', 7], ['import', 7],
    ['lighting-review-queue', 5], ['lighting-review', 7], ['lighting-bind', 8], ['lighting-unbind', 7],
  ]);
  const count = counts.get(action ?? '');
  const binding = action === 'lighting-bind' || action === 'lighting-unbind';
  const revisionNumber = revision !== undefined && /^[1-9]\d{0,15}$/.test(revision) ? Number(revision) : NaN;
  if (args.length !== count || !address || !isUuid(home) || !key || !email ||
      ((action === 'approve' || action === 'revoke') && !isUuid(target)) ||
      (action === 'approve' && !isPublicKey(proof)) ||
      (action === 'import' && (!target || !proof || !/^[a-f0-9]{64}$/i.test(proof))) ||
      (binding && (!isUuid(target) || !isUuid(proof))) ||
      (action === 'lighting-bind' && !Number.isSafeInteger(revisionNumber)) ||
      (action === 'lighting-review' && (!isUuid(target) || (proof !== 'on' && proof !== 'off')))) {
    throw new Error('Invalid cluster-owner command or arguments. See the installed cluster pilot guide.');
  }
  if (!Array.isArray(input) || input.length !== (action === 'approve' ? 3 : 2)) throw new Error('Invalid owner credentials.');
  const [password, totp, code] = input as unknown[];
  if (typeof password !== 'string' || typeof totp !== 'string' || (action === 'approve' && !isUuid(code))) {
    throw new Error('Invalid owner credentials or pairing code.');
  }

  const origin = projectOrigin(address);
  const publishableKey = clientKey(key);
  const seed = action === 'import' && target && proof ? await reviewedInitialImport(target, proof, { origin, home }) : null;
  const auth = new NodeAuth(origin, publishableKey);
  let activeToken: string | undefined;
  try {
    const session = await auth.signIn(email, password);
    activeToken = session.accessToken;
    activeToken = await auth.verifyOwner(session, totp);
    const api = new ControlPlane({ origin, home, publishableKey, accessToken: activeToken });
    if (action === 'list') return await api.listNodes();
    if (seed) return initialImportReceipt(await api.publishInitialImport(seed));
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
  } catch (error) {
    if (error instanceof AuthRejected) throw new Error('Owner sign-in or MFA was rejected.');
    throw error;
  } finally {
    if (activeToken) await auth.signOut(activeToken).catch(() => {});
  }
}
