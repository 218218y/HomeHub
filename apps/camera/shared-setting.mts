// A setting that the computers of the home share. The application writes its own edits to one file, and the platform
// brings what the cloud holds in another. An edit is shown until the cloud has answered it.
import { randomUUID } from 'node:crypto';
import { readSettings } from './settings-file.mts';

export interface LocalEdit {
  editId?: string;
  editScope?: string | null;
}
export interface Projection<Row> {
  scope?: string;
  items?: Record<string, Row & { revision?: number }>;
  processed?: Record<string, { editId?: string; conflict?: boolean }>;
}

/** What the platform wrote last. Before that there is nothing. */
export async function readProjection<Row>(file: URL): Promise<Projection<Row>> {
  const value = await readSettings(file);
  return value.format === 1 && typeof value.scope === 'string' && value.items && value.processed ? value : {};
}

/** Whether an edit made here still waits for the answer of the cloud. */
export const waiting = (id: string, local: LocalEdit | undefined, cloud: Projection<unknown>) =>
  Boolean(
    local?.editId &&
    (local.editScope === null || local.editScope === cloud.scope) &&
    cloud.processed?.[id]?.editId !== local.editId,
  );

/** What the platform needs to send this edit once, after the edits that came before it. */
export const newEdit = (id: string, previous: LocalEdit | undefined, cloud: Projection<unknown>) => ({
  editId: randomUUID() as string,
  editScope: cloud.scope ?? null,
  baseRevision: cloud.items?.[id]?.revision ?? 0,
  priorEdit: waiting(id, previous, cloud) ? previous!.editId! : null,
});
