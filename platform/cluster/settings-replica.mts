import { randomUUID } from 'node:crypto';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';

// How a setting that the home's computers share is kept the same on all of them. The application
// writes its own edits to one file and never the cloud's copy; the replica sends each edit once and
// writes the cloud's rows, with a receipt for every edit the cloud has processed, to another. The
// application shows its own edit until the receipt appears. A receipt says whether another computer
// changed the setting first, in which case the cloud's row stands.
//
// Each setting supplies only how it is read, checked and sent. Rows are never removed in the cloud: a
// setting that was cleared stays as a row without a value, so an old file cannot bring it back.

export type Receipt = { editId: string; conflict: boolean };

/** What an application recorded about one change. */
export type Edit = {
  value?: unknown;
  editId?: unknown;
  /** The cloud and home the edit was made for, or null when it was made before joining one. */
  editScope?: unknown;
  baseRevision?: unknown;
  priorEdit?: unknown;
};

/** A value from before the setting was shared. It is sent only while the cloud has no row for it. */
export type InitialValue = { value: unknown; initial: true };

export type Setting<Value, Row> = {
  /** Used in errors, for example "Dreame alias". */
  name: string;
  value(input: unknown, key: string): Value;
  row(input: unknown, key: string): Row;
  change(key: string, value: Value, expected: number, editId: string, previous: string | null): Promise<unknown>;
};

export const replicaScope = (api: Pick<ControlPlane, 'origin' | 'home'>) => JSON.stringify([api.origin, api.home]);

export const isRevision = (value: unknown, minimum = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;

/** One pass sends a few changes and leaves the rest for the next, so it never holds an application for long. */
export class WriteBudget {
  #left: number;
  #deadline: number;
  constructor(milliseconds = 8000, writes = 8) {
    this.#left = writes;
    this.#deadline = performance.now() + milliseconds;
  }
  take() {
    if (this.#left <= 0 || performance.now() >= this.#deadline) return false;
    this.#left--;
    return true;
  }
}

/** The receipts of the previous pass, unless they belong to another cloud or home. */
export function previousReceipts(projection: Record<string, unknown>, scope: string) {
  return projection.scope === scope ? jsonObject(projection.processed ?? {}) : {};
}

function matchingReceipt(input: unknown, editId: string): Receipt | null {
  if (!input || typeof input !== 'object') return null;
  const { editId: processed, conflict } = input as Record<string, unknown>;
  return processed === editId && typeof conflict === 'boolean' ? { editId, conflict } : null;
}

/**
 * Sends what the cloud has not processed yet and puts the rows it answers with into items.
 * complete is false when the budget ended first; sent is the number of changes that went out.
 */
export async function sendEdits<Value, Row>(
  setting: Setting<Value, Row>,
  edits: Iterable<readonly [string, Edit | InitialValue]>,
  {
    items,
    receipts,
    accepts,
    budget = new WriteBudget(),
  }: {
    items: Record<string, Row>;
    receipts: Record<string, unknown>;
    /** Whether an edit belongs to this cloud and home. */
    accepts: (editScope: unknown) => boolean;
    budget?: WriteBudget;
  },
) {
  const processed: Record<string, Receipt> = {};
  let sent = 0;
  let complete = true;
  for (const [key, edit] of edits) {
    let editId: string | null = null;
    let expected = 0;
    let previous: string | null = null;
    if ('initial' in edit) {
      if (items[key]) continue;
    } else {
      const { editId: id, baseRevision, priorEdit } = edit;
      if (!isUuid(id) || !isRevision(baseRevision) || (priorEdit !== null && !isUuid(priorEdit)))
        throw new Error(`Invalid ${setting.name} edit`);
      [editId, expected, previous] = [id, baseRevision, priorEdit];
      const receipt = matchingReceipt(receipts[key], editId);
      if (receipt) {
        processed[key] = receipt;
        continue;
      }
      if (!accepts(edit.editScope)) continue;
    }
    if (!budget.take()) {
      complete = false;
      continue;
    }
    sent++;
    const result = jsonObject(
      await setting.change(key, setting.value(edit.value, key), expected, editId ?? randomUUID(), previous),
    );
    if (typeof result.conflict !== 'boolean') throw new Error(`Invalid ${setting.name} result`);
    if (result.row !== null) items[key] = setting.row(result.row, key);
    if (editId) processed[key] = { editId, conflict: result.conflict };
  }
  return { processed, complete, sent };
}
