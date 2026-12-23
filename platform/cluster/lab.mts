import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { ControlPlane, jsonObject, pairingProof } from './control-plane.mts';
import { catalogMutation, CatalogReplica, catalogResult, inventoryPreview } from './catalog.mts';
import { definitionAdapter, definitionMutation, definitionReceipt } from './definition-contract.mts';
import { definitionsPreview, initialImportPreview } from './definition-preview.mts';
import { DefinitionReplica } from './definition-replica.mts';
import { labProfilePath, nodeIdentity } from './identity.mts';

async function readInput() {
  if (process.stdin.isTTY) throw new Error('Cluster lab input must arrive via stdin');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 114688) throw new Error('Cluster lab input exceeded its size limit');
    chunks.push(chunk);
  }
  return jsonObject(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

// Source-only lab entry point. There is no installed service or hardware dispatcher on this path.
async function run() {
  if (process.argv[2] === 'initial-preview') {
    const [origin, home, output, climate, lighting] = process.argv.slice(3);
    if (process.argv.length !== 8 || !origin || !home || !output || !climate || !lighting)
      throw new Error('Invalid initial preview arguments');
    const seed = await initialImportPreview(origin, home, {
      climate: climate === '-' ? null : climate,
      lighting: lighting === '-' ? null : lighting,
    });
    await writeFile(output, JSON.stringify(seed, null, 2) + '\n', { flag: 'wx' });
    return { catalog: seed.devices.length, climate: seed.climate.length, lighting: seed.lighting.length };
  }
  const [command, profile, argument, ...extra] = process.argv.slice(2);
  if (!extra.length && argument && (profile === 'climate' || profile === 'lighting')) {
    if (command === 'catalog-preview') return inventoryPreview(profile, argument);
    if (command === 'definitions-preview') return definitionsPreview(profile, argument, (await readInput()).bindings);
  }
  const nodeCommands = ['pair', 'contact', 'catalog-sync', 'definitions-sync'];
  const ownerCommands = ['approve', 'revoke', 'list', 'catalog-mutate', 'definitions-mutate'];
  if (
    extra.length ||
    !command ||
    (nodeCommands.includes(command) ? !profile : !ownerCommands.includes(command) || !!profile) ||
    (command === 'definitions-sync' ? !argument : argument !== undefined)
  )
    throw new Error('Invalid cluster lab command');

  const input = await readInput();
  const api = new ControlPlane(input);
  switch (command) {
    case 'pair': {
      const proof = { ...(await nodeIdentity(profile!, api, true)), code: randomUUID() };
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
      const replica = new CatalogReplica(`${labProfilePath(profile!)}.catalog.sqlite3`, {
        origin: api.origin,
        home: api.home,
        nodeId,
      });
      try {
        const cursor = replica.cursor();
        return replica.apply(cursor, await api.readCatalog(cursor));
      } finally {
        replica.close();
      }
    }
    case 'catalog-mutate':
      return catalogResult(await api.mutateCatalog(catalogMutation(input.mutation)));
    case 'definitions-mutate':
      return definitionReceipt(await api.mutateDefinitions(definitionMutation(input.mutation)));
    case 'definitions-sync': {
      const adapter = definitionAdapter(argument);
      const { nodeId } = await nodeIdentity(profile!, api);
      await api.contact(nodeId);
      const replica = new DefinitionReplica(`${labProfilePath(profile!)}.${adapter}.definitions.sqlite3`, {
        origin: api.origin,
        home: api.home,
        nodeId,
        adapter,
      });
      try {
        const cursor = replica.cursor();
        return replica.apply(cursor, await api.readDefinitions(adapter, cursor));
      } finally {
        replica.close();
      }
    }
  }
}

try {
  console.log(JSON.stringify(await run()));
} catch {
  // Input, HTTP diagnostics and process output can include credentials or pairing proofs.
  console.error(
    'Cluster lab operation failed. Check its arguments, project, access token, pairing state and Windows profile.',
  );
  process.exitCode = 1;
}
