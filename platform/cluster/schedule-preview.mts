import { execFile } from 'node:child_process';
import { document } from './definition-contract.mts';

type Adapter = 'climate' | 'lighting';
type PlanInput = {
  catalog: { cursor: number };
  definitions: { cursor: number; adapter: Adapter };
  afterUtc: string;
  throughUtc: string;
};

export function previewWindow(after?: string, through?: string) {
  const now = Date.now();
  if (after === undefined && through === undefined) {
    return { afterUtc: new Date(now).toISOString(), throughUtc: new Date(now + 2 * 86400000).toISOString() };
  }
  const utc = (value?: string) => {
    if (!value || !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) {
      throw new Error('Use UTC ISO timestamps ending in Z');
    }
    const stamp = new Date(value);
    if (!Number.isFinite(stamp.getTime()) || stamp.toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, '$1.000Z')) {
      throw new Error('Use valid UTC timestamps');
    }
    return stamp;
  };
  const start = utc(after);
  const end = utc(through);
  const duration = end.getTime() - start.getTime();
  if (duration <= 0 || duration > 8 * 86400000) throw new Error('Select a plan window of up to eight days');
  return { afterUtc: start.toISOString(), throughUtc: end.toISOString() };
}

export async function schedulePreview(executable: string, input: PlanInput) {
  const payload = Buffer.from(JSON.stringify(input));
  if (payload.length > 393216) throw new Error('Shared configuration exceeds the installed planner input limit');
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      executable,
      ['--homehub-plan'],
      {
        windowsHide: true,
        timeout: 12000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) reject(new Error('The installed component could not preview this configuration and time window'));
        else resolve(stdout);
      },
    );
    // The callback handles early process exit without exposing the planner input.
    child.stdin?.on('error', () => {});
    child.stdin?.end(payload);
  });
  if (Buffer.byteLength(result) > 480000)
    throw new Error('The plan is too large to display. Select a shorter UTC window.');
  let plan;
  try {
    plan = document(JSON.parse(result), [
      'adapter',
      'catalogCursor',
      'definitionCursor',
      'conflicts',
      'occurrences',
      'operations',
    ]);
  } catch {
    throw new Error('Invalid installed schedule plan');
  }
  if (
    plan.adapter !== input.definitions.adapter ||
    plan.definitionCursor !== input.definitions.cursor ||
    plan.catalogCursor !== input.catalog.cursor ||
    !Array.isArray(plan.conflicts) ||
    !Array.isArray(plan.occurrences) ||
    !Array.isArray(plan.operations)
  )
    throw new Error('Invalid installed schedule plan');
  return {
    adapter: plan.adapter,
    catalogCursor: plan.catalogCursor,
    definitionCursor: plan.definitionCursor,
    conflicts: plan.conflicts,
    occurrences: plan.occurrences,
    operations: plan.operations,
    afterUtc: input.afterUtc,
    throughUtc: input.throughUtc,
    writeReady: false,
  };
}
