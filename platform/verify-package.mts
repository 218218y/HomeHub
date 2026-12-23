import { release } from './integrity.mts';
import { trustedRelease } from './release-trust.mts';

const [path, id, mode] = process.argv.slice(2);
if (!path || !id) throw new Error('A package directory and a component are required.');
await (mode === '--build-integrity' ? release : trustedRelease)(path, id);
