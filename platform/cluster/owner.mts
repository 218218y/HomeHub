import { clientKey, ControlPlane, isPublicKey, isUuid, projectOrigin } from './control-plane.mts';
import { AuthRejected, NodeAuth } from './node-auth.mts';

export async function manageOwner(args: string[], input: unknown) {
  const [action, address, home, key, email, nodeId, publicKey, ...rest] = args;
  if (rest.length || !address || !isUuid(home) || !key || !email ||
      (action === 'list' ? args.length !== 5 : action === 'revoke' ? args.length !== 6 || !isUuid(nodeId) :
        action !== 'approve' || args.length !== 7 || !isUuid(nodeId) || !isPublicKey(publicKey))) {
    throw new Error('Use cluster-owner list|approve|revoke PROJECT_URL HOME_ID PUBLISHABLE_KEY OWNER_EMAIL [NODE_ID [PUBLIC_KEY]].');
  }
  if (!Array.isArray(input) || input.length !== (action === 'approve' ? 3 : 2)) throw new Error('Invalid owner credentials.');
  const [password, totp, code] = input as unknown[];
  if (typeof password !== 'string' || typeof totp !== 'string' || (action === 'approve' && !isUuid(code))) {
    throw new Error('Invalid owner credentials or pairing code.');
  }

  const origin = projectOrigin(address);
  const publishableKey = clientKey(key);
  const auth = new NodeAuth(origin, publishableKey);
  let activeToken: string | undefined;
  try {
    const session = await auth.signIn(email, password);
    activeToken = session.accessToken;
    activeToken = await auth.verifyOwner(session, totp);
    const api = new ControlPlane({ origin, home, publishableKey, accessToken: activeToken });
    if (action === 'list') return await api.listNodes();
    if (action === 'revoke' && isUuid(nodeId)) {
      await api.revoke(nodeId);
      return { nodeId, revoked: true };
    }
    if (!isUuid(nodeId) || !isUuid(code) || !isPublicKey(publicKey)) throw new Error('Invalid pairing proof.');
    await api.approve({ nodeId, publicKey, code });
    return { nodeId, approved: true };
  } catch (error) {
    if (error instanceof AuthRejected) throw new Error('Owner sign-in or MFA was rejected.');
    throw error;
  } finally {
    if (activeToken) await auth.signOut(activeToken).catch(() => {});
  }
}
