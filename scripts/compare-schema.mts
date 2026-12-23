// Compares two results of supabase/fingerprint.sql: the one CI made from the migrations, and one
// read from a live project. It connects to nothing. A difference ends with exit code 1.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

type Fingerprint = Record<string, string>;

/** Accepts the object itself, or the rows that a SQL client returns around it. */
export function readFingerprint(text: string): Fingerprint {
  let value: unknown = JSON.parse(text);
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (value && typeof value === 'object' && 'fingerprint' in value) value = value.fingerprint;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not a schema fingerprint');
  const entries = Object.entries(value);
  if (!entries.length || !entries.every(([, digest]) => typeof digest === 'string' && /^[0-9a-f]{32}$/.test(digest)))
    throw new Error('Not a schema fingerprint');
  return Object.fromEntries(entries);
}

export function compareSchemas(expected: Fingerprint, actual: Fingerprint) {
  const names = (from: Fingerprint, keep: (name: string) => boolean) => Object.keys(from).filter(keep).sort();
  return {
    missing: names(expected, name => !Object.hasOwn(actual, name)),
    unexpected: names(actual, name => !Object.hasOwn(expected, name)),
    changed: names(expected, name => Object.hasOwn(actual, name) && actual[name] !== expected[name]),
  };
}

async function main([expected, actual]: string[]) {
  if (!expected || !actual) throw new Error('Use node scripts/compare-schema.mts MIGRATIONS.json PROJECT.json');
  const difference = compareSchemas(
    readFingerprint(await readFile(expected, 'utf8')),
    readFingerprint(await readFile(actual, 'utf8')),
  );
  const lines = Object.entries(difference).flatMap(([kind, names]) => names.map(name => `${kind}: ${name}`));
  console.log(lines.length ? lines.join('\n') : 'The project has exactly the schema of the migrations.');
  process.exitCode = lines.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
