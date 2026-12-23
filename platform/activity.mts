import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { ActivityLog } from './activity-log.mts';
import { data } from './paths.mts';

const kept = 3;
const file = join(data, 'logs', 'activity.jsonl');
const older = (index: number) => join(data, 'logs', 'activity.' + index + '.jsonl');
function unlessMissing(error: unknown) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}

const storage = {
  size: () =>
    fs.stat(file).then(
      info => info.size,
      error => {
        unlessMissing(error);
        return 0;
      },
    ),
  async append(text: string) {
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.appendFile(file, text);
  },
  async rotate() {
    await fs.rm(older(kept), { force: true });
    for (let index = kept - 1; index > 0; index--) await fs.rename(older(index), older(index + 1)).catch(unlessMissing);
    await fs.rename(file, older(1)).catch(unlessMissing);
  },
  read: () =>
    Promise.all(
      [3, 2, 1]
        .map(older)
        .concat(file)
        .map(path =>
          fs.readFile(path, 'utf8').catch(error => {
            unlessMissing(error);
            return '';
          }),
        ),
    ),
};

export const openActivityLog = (outcome?: (error?: unknown) => void) => new ActivityLog(storage, outcome);

/** The lines of one action or run, or the latest ones. */
export async function readActivity(reference?: string) {
  const entries = await openActivityLog().entries();
  if (reference === undefined) return entries.slice(-200);
  const wanted = reference.toLowerCase().replaceAll('-', '');
  if (!/^[a-f0-9]{32}$/.test(wanted))
    throw new Error('Use Manage.cmd trace ID, with the ID of a request, a run or a maintenance operation');
  const direct = entries.filter(entry => entry.request === wanted || entry.run === wanted);
  // A request can start a run, and the run is what the engine keeps reporting.
  const runs = new Set(direct.flatMap(entry => entry.run ?? []));
  const requests = new Set(direct.flatMap(entry => entry.request ?? []));
  return entries.filter(entry => (entry.run && runs.has(entry.run)) || (entry.request && requests.has(entry.request)));
}
