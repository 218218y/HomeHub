import { randomUUID } from 'node:crypto';
import { ControlPlane, jsonObject, pairingProof } from './control-plane.mts';
import { nodeIdentity } from './identity.mts';

// Source-only lab entry point. There is no installed service or hardware dispatcher on this path.
async function run() {
  const [command, profile, ...extra] = process.argv.slice(2);
  if (extra.length || !command || !['pair', 'approve', 'revoke', 'contact', 'list'].includes(command) ||
      (['pair', 'contact'].includes(command) ? !profile : profile !== undefined) || process.stdin.isTTY) {
    throw new Error('Usage: node platform/cluster/lab.mts pair|contact PROFILE, or approve|revoke|list. Supply JSON via stdin.');
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 16384) throw new Error('Cluster lab input exceeded its size limit');
    chunks.push(chunk);
  }
  const input = jsonObject(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const api = new ControlPlane(input);
  switch (command) {
    case 'pair': {
      const proof = { ...await nodeIdentity(profile!, api, true), code: randomUUID() };
      await api.pair(proof);
      return proof;
    }
    case 'contact':
      return api.contact((await nodeIdentity(profile!, api)).nodeId);
    case 'approve':
      await api.approve(pairingProof(input.proof));
      return { approved: true };
    case 'revoke':
      if (typeof input.nodeId !== 'string') throw new Error('A cluster node ID is required');
      await api.revoke(input.nodeId);
      return { revoked: true };
    case 'list':
      return api.listNodes();
  }
}

try { console.log(JSON.stringify(await run())); }
catch {
  // Input, HTTP diagnostics and process output can include credentials or pairing proofs.
  console.error('Cluster lab operation failed. Check its arguments, project, access token, pairing state and Windows profile.');
  process.exitCode = 1;
}
