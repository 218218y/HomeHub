import { randomUUID } from 'node:crypto';
import { ControlPlane, jsonObject, pairingProof } from './control-plane.mts';
import { catalogMutation, CatalogReplica, catalogResult, inventoryPreview } from './catalog.mts';
import { labProfilePath, nodeIdentity } from './identity.mts';

// Source-only lab entry point. There is no installed service or hardware dispatcher on this path.
async function run() {
  const [command, profile, source, ...extra] = process.argv.slice(2);
  if (command === 'catalog-preview' && (profile === 'climate' || profile === 'lighting') && source && !extra.length) {
    return inventoryPreview(profile, source);
  }
  if (source !== undefined || !command || !['pair', 'approve', 'revoke', 'contact', 'list', 'catalog-sync', 'catalog-mutate'].includes(command) ||
      (['pair', 'contact', 'catalog-sync'].includes(command) ? !profile : profile !== undefined) || process.stdin.isTTY) {
    throw new Error('Invalid cluster lab command');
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
    case 'catalog-sync': {
      const { nodeId } = await nodeIdentity(profile!, api);
      await api.contact(nodeId);
      const replica = new CatalogReplica(`${labProfilePath(profile!)}.catalog.sqlite3`, { origin: api.origin, home: api.home, nodeId });
      try {
        const cursor = replica.cursor();
        return replica.apply(cursor, await api.readCatalog(cursor));
      } finally { replica.close(); }
    }
    case 'catalog-mutate':
      return catalogResult(await api.mutateCatalog(catalogMutation(input.mutation)));
  }
}

try { console.log(JSON.stringify(await run())); }
catch {
  // Input, HTTP diagnostics and process output can include credentials or pairing proofs.
  console.error('Cluster lab operation failed. Check its arguments, project, access token, pairing state and Windows profile.');
  process.exitCode = 1;
}
