import { release } from './integrity.mjs';

const [path, id] = process.argv.slice(2);
await release(path, id);
