import { clientKey, ControlPlane, isPublicKey, isUuid, projectOrigin } from './control-plane.mts';
import { initialImportReceipt, reviewedInitialImport } from './initial-import.mts';
import { AuthRejected, NodeAuth } from './node-auth.mts';

export async function manageOwner(args: string[], input: unknown) {
  const [action, address, home, key, email, target, proof] = args;
  const count = action === 'list' ? 5 : action === 'revoke' ? 6 : action === 'approve' || action === 'import' ? 7 : 0;
  if (args.length !== count || !address || !isUuid(home) || !key || !email ||
      ((action === 'approve' || action === 'revoke') && !isUuid(target)) ||
      (action === 'approve' && !isPublicKey(proof)) ||
      (action === 'import' && (!target || !proof || !/^[a-f0-9]{64}$/i.test(proof)))) {
    throw new Error('Use cluster-owner list|approve|revoke|import PROJECT_URL HOME_ID PUBLISHABLE_KEY OWNER_EMAIL [NODE_ID [PUBLIC_KEY] | REVIEWED_FILE SHA256].');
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
