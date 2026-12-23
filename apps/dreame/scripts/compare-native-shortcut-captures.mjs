// Offline, read-only comparison of the explicit Rust qualification captures.
// No network, credentials, or robot commands. Output is private research data.
import { readFileSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const MAX_FILE = 4 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 0xffffffff;

function indexRows(rows, label) {
  if (!Array.isArray(rows) || rows.length > 128) throw Error(`Invalid ${label}`);
  const result = new Map();
  for (const row of rows) {
    if (!object(row) || !validId(row.id) || result.has(row.id)) throw Error(`Invalid or duplicate ${label} ID`);
    result.set(row.id, row);
  }
  return result;
}

function validate(capture) {
  if (
    !object(capture) ||
    capture.schemaVersion !== 1 ||
    capture.targetName !== 'HH-RESEARCH' ||
    !Number.isSafeInteger(capture.capturedAtUnixMs) ||
    capture.capturedAtUnixMs <= 0 ||
    ![capture.model, capture.firmware, capture.localDeviceId].every(v => typeof v === 'string' && v.length > 0)
  ) {
    throw Error('Invalid capture metadata');
  }
  const catalogue = indexRows(capture.catalogue, 'catalogue');
  const bindings = indexRows(capture.bindings, 'bindings');
  if (
    capture.targetId === null
      ? capture.detail !== null
      : !validId(capture.targetId) || !catalogue.has(capture.targetId) || !Array.isArray(capture.detail)
  ) {
    throw Error('Invalid research target');
  }
  return { catalogue, bindings };
}

const escapePointer = key => String(key).replaceAll('~', '~0').replaceAll('/', '~1');
function changes(before, after, path, output) {
  if (isDeepStrictEqual(before, after)) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let i = 0; i < Math.max(before.length, after.length); i++)
      changes(before[i], after[i], `${path}/${i}`, output);
  } else if (object(before) && object(after)) {
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      changes(
        Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined,
        `${path}/${escapePointer(key)}`,
        output,
      );
    }
  } else {
    // Do not print private names or raw unknown fields; paths locate the values
    // in the private input captures. Missing and explicit null differ.
    output.push({ path, change: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed' });
  }
}

function compareRows(before, after, label, output) {
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b)) {
    changes(before.get(id), after.get(id), `/${label}/${id}`, output);
  }
}

export function compareCaptures(before, after) {
  const a = validate(before),
    b = validate(after);
  if (
    before.model !== after.model ||
    before.firmware !== after.firmware ||
    before.localDeviceId !== after.localDeviceId
  ) {
    throw Error('Captures must come from the same selected device and firmware');
  }
  if (after.capturedAtUnixMs <= before.capturedAtUnixMs) throw Error('Captures must be in chronological order');
  const output = [];
  compareRows(a.catalogue, b.catalogue, 'catalogueById', output);
  compareRows(a.bindings, b.bindings, 'bindingsById', output);
  // Capture reordering separately from per-ID changes, without treating a
  // newly inserted or removed shortcut as evidence of a reorder.
  const commonBefore = [...a.catalogue.keys()].filter(id => b.catalogue.has(id));
  const commonAfter = [...b.catalogue.keys()].filter(id => a.catalogue.has(id));
  if (!isDeepStrictEqual(commonBefore, commonAfter)) output.push({ path: '/catalogueOrder', change: 'changed' });
  // Array order within the task payload is material. Do not sort stages or rooms.
  changes(before.detail, after.detail, '/detail', output);
  const targetChange =
    before.targetId === after.targetId
      ? 'same'
      : before.targetId === null
        ? 'createdOrNamed'
        : after.targetId === null
          ? 'removedOrRenamed'
          : 'identityChanged';
  return { targetChange, beforeTargetId: before.targetId, afterTargetId: after.targetId, changes: output };
}

function load(path) {
  if (statSync(path).size > MAX_FILE) throw Error('Capture exceeds size limit');
  const data = readFileSync(path);
  if (data.length > MAX_FILE) throw Error('Capture exceeds size limit');
  return JSON.parse(data.toString('utf8'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4)
      throw Error('Usage: node scripts/compare-native-shortcut-captures.mjs BEFORE.json AFTER.json');
    console.log(JSON.stringify(compareCaptures(load(process.argv[2]), load(process.argv[3])), null, 2));
  } catch (error) {
    // JSON.parse errors can contain input values. Do not echo those.
    console.error(
      error instanceof SyntaxError
        ? 'Invalid capture JSON'
        : error instanceof Error
          ? error.message
          : 'Comparison failed',
    );
    process.exitCode = 1;
  }
}
