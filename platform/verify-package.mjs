import { release } from './integrity.mjs';
import { trustedRelease } from './release-trust.mjs';

const [path, id, mode] = process.argv.slice(2);
await (mode === '--build-integrity' ? release : trustedRelease)(path, id);
