import {
  civil,
  inHours,
  nextTime,
  type Condition,
  type HomeRule,
  type RuleApp,
  type TimeTrigger,
} from '../home-rules-contract.mts';
import type { ProblemStep } from '../home-problems.mts';
import type { Occurrence } from '../problem-log.mts';
import { isWorkday, type RestTrigger } from '../rest-days.mts';
import { jsonObject } from './control-plane.mts';
import { windowOf } from './home-rules.mts';

// Looks back at the schedules of the home: whether each was carried out, and by which device it was not. The rules are
// looked up in the cloud only after one of them had to act, and the applications on this computer tell their own.

type Rule = { id: string; revision: number; value: HomeRule };
type Rules = {
  view(): { connected: boolean; rules: readonly Rule[] };
  runs(): Promise<unknown>;
  now(): number;
};
/** What an application on this computer tells about its schedules, through the Hub. */
export type ScheduleReport = {
  results: { id: string; title: string; device: string; at: number; code: string | null }[];
  /** The schedules whose every occurrence leaves a result, for noticing one that nobody carried out. */
  expected: { id: string; title: string; device: string; version: string; when: TimeTrigger; last: number | null }[];
};
export interface WatchServices {
  rules: Rules;
  /** Null while the application does not run on this computer. */
  report(app: RuleApp): Promise<ScheduleReport | null>;
  /** How many computers of the home come before this one. */
  rank(): number;
  happened(occurrence: Occurrence): void;
  storage: { read(): Promise<unknown>; write(value: unknown): Promise<void> };
}
type Known = { version: string; from: number };
type Definition = { key: string; version: string; when: TimeTrigger | RestTrigger; late: number; only?: Condition[] };

const minute = 60_000;
const day = 24 * 60 * minute;
/** A rule that had to act is looked up this long after its last chance, when its outcome is written as well. */
const settled = 90_000;
/** A run without an outcome is given this long, which is more than any rule may take. */
const longest = 25 * minute;
const appsEvery = 5 * minute;
/** Rules that wait for a device have no hour. What other computers did for them is looked up this often. */
const stateEvery = 6 * 60 * minute;
const retryAfter = 2 * minute;
const keeps = ['climate', 'lighting', 'aircare'] as const;
/** What is normal for a computer that is turned off at night, or that is not at home. */
const absent = new Set(['missed', 'unreachable']);
const fine = new Set(['verified', 'sent']);

const verdict = (failed: readonly { code: string | null }[], all: number) =>
  failed.length < all ? 'partly' : failed.every(({ code }) => code === 'unconfirmed') ? 'unconfirmed' : 'failed';

export class ScheduleWatch {
  readonly #services: WatchServices;
  #known = new Map<string, Known>();
  #changed = false;
  #appsAt = -Infinity;
  #rulesAt = -Infinity;
  /** When the runs have to be read even if no rule had an hour. */
  #lookAt = Infinity;
  #busy = false;

  constructor(services: WatchServices) {
    this.#services = services;
  }

  async load(): Promise<void> {
    const saved = Object.entries(jsonObject((await this.#services.storage.read()) ?? {}));
    for (const [key, value] of saved) {
      const { version, from } = jsonObject(value);
      if (typeof version === 'string' && typeof from === 'number') this.#known.set(key, { version, from });
    }
    // A rule that was under way when this computer stopped has no outcome, and that is known only from the cloud.
    if ([...this.#known.keys()].some(key => key.startsWith('rule ')))
      this.#lookAt = this.#services.rules.now() + longest;
  }

  /** This computer carried out a rule, so there is something to look up. */
  acted(): void {
    this.#lookAt = Math.min(this.#lookAt, this.#services.rules.now() + settled);
  }

  async tick(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      await this.#rules();
      await this.#applications();
      if (this.#changed) {
        this.#changed = false;
        await this.#services.storage.write(Object.fromEntries(this.#known));
      }
    } finally {
      this.#busy = false;
    }
  }

  /**
   * The occurrences whose time has passed since the last look. A schedule is answerable from the moment in which this
   * computer first saw it as it is now.
   */
  #due({ key, version, when, late, only = [] }: Definition, now: number): number[] {
    const known = this.#known.get(key);
    if (known?.version !== version) {
      this.#known.set(key, { version, from: now });
      this.#changed = true;
      return [];
    }
    const until = now - late - settled;
    const found: number[] = [];
    let at = nextTime(when, Math.max(known.from, now - 7 * day));
    for (; at !== null && at <= until; at = nextTime(when, at + 1)) if (!excluded(only, at)) found.push(at);
    return found;
  }
  #settle(key: string, at: number) {
    const known = this.#known.get(key);
    if (!known || known.from > at) return;
    this.#known.set(key, { ...known, from: at + 1 });
    this.#changed = true;
  }
  #forget(prefix: string, present: readonly string[]) {
    for (const key of this.#known.keys())
      if (key.startsWith(prefix) && !present.includes(key)) {
        this.#known.delete(key);
        this.#changed = true;
      }
  }

  async #rules() {
    const { rules, happened } = this.#services;
    const { connected, rules: list } = rules.view();
    const now = rules.now();
    if (!connected || now < this.#rulesAt) return;
    this.#forget(
      'rule ',
      list.map(({ id }) => 'rule ' + id),
    );
    const due = list.flatMap(({ id, revision, value }) => {
      const { enabled, when, only } = value;
      if (!enabled || when.kind === 'state') return [];
      const key = 'rule ' + id;
      const times = this.#due({ key, version: String(revision), when, late: windowOf(value), only }, now);
      return times.length ? [{ key, id, value, times }] : [];
    });
    if (this.#lookAt === Infinity && list.some(({ value }) => value.enabled && value.when.kind === 'state'))
      this.#lookAt = now + stateEvery;
    if (!due.length && now < this.#lookAt) return;
    // Whatever goes wrong, the cloud is not asked again at once.
    this.#rulesAt = now + retryAfter;
    const rows = runRows(await rules.runs());
    this.#lookAt = Infinity;
    for (const run of rows) {
      const key = 'rule ' + run.rule;
      const told = { key, app: run.steps[0]?.app ?? 'platform', title: run.name, at: run.at };
      if (run.state === 'done') {
        const failed = run.steps.filter(({ code }) => !fine.has(code));
        happened({ ...told, steps: failed, code: failed.length ? verdict(failed, run.steps.length) : null });
      } else if (run.state === 'unreachable') happened({ ...told, steps: run.steps, code: 'unreachable' });
      else if (run.state === 'running') {
        if (run.at < now - longest) happened({ ...told, steps: [], code: 'lost' });
        else this.#lookAt = Math.min(this.#lookAt, run.at + longest + minute);
      }
    }
    // The cloud tells the last runs only. What is older than all of them cannot be judged.
    const oldest = rows.length >= 60 ? rows[0]!.at : -Infinity;
    for (const { key, id, value, times } of due)
      for (const at of times) {
        const ran = rows.some(
          run => run.rule === id && run.at >= at - 10_000 && run.at <= at + windowOf(value) + minute,
        );
        if (!ran && at > oldest)
          happened({ key, app: value.do[0]!.app, title: value.name, at, steps: [], code: 'missed' });
        this.#settle(key, at);
      }
  }

  async #applications() {
    const now = this.#services.rules.now();
    if (now >= this.#appsAt && now - this.#appsAt < appsEvery) return;
    this.#appsAt = now;
    for (const app of keeps) {
      // An application that does not answer is told of by its own condition.
      const report = await this.#services.report(app).catch(() => null);
      if (report) this.#application(app, report, now);
    }
  }

  #application(app: RuleApp, { results, expected }: ScheduleReport, now: number) {
    const { happened, rank } = this.#services;
    const alone = rank() === 0;
    const occurrences = new Map<string, ScheduleReport['results']>();
    for (const result of results) {
      const key = [result.at, result.id].join(' ');
      occurrences.set(key, [...(occurrences.get(key) ?? []), result]);
    }
    for (const group of [...occurrences.values()].sort((a, b) => a[0]!.at - b[0]!.at)) {
      const { id, title, at } = group[0]!;
      // Another computer of the home does what this one could not. Only the first one has to be there.
      const judged = group.filter(({ code }) => code === null || alone || !absent.has(code));
      const failed = judged.filter(({ code }) => code !== null);
      if (!judged.length) continue;
      const steps = failed.map(({ device, code }) => ({ app, name: device, code: code! }));
      const missed = failed.length === judged.length && failed.every(({ code }) => code === 'missed');
      happened({
        ...{ key: `schedule ${app} ${id}`, app, title, at, steps: missed ? [] : steps },
        code: missed ? 'computerOff' : failed.length ? verdict(failed, judged.length) : null,
      });
    }
    const prefix = `schedule ${app} `;
    this.#forget(
      prefix,
      expected.map(({ id }) => prefix + id),
    );
    for (const { id, title, version, when, last } of expected) {
      const key = prefix + id;
      for (const at of this.#due({ key, version, when, late: minute }, now)) {
        if (last === null || last < at - 10_000) happened({ key, app, title, at, steps: [], code: 'missed' });
        this.#settle(key, at);
      }
    }
  }
}

/** Whether the rule was not meant to act at this moment. What only a device can answer does not excuse silence. */
const excluded = (only: readonly Condition[], at: number) =>
  only.some(condition =>
    condition.kind === 'hours'
      ? !inHours(condition, civil(at).time)
      : condition.kind === 'workdays' && !isWorkday(condition, at),
  );

type Run = { rule: string; name: string; state: string; at: number; steps: ProblemStep[] };
/** Oldest first. */
function runRows(input: unknown): Run[] {
  if (!Array.isArray(input)) throw new Error('Invalid home rule runs');
  const rows = input.map((row): Run => {
    const { rule, name, state, at, steps, outcomes } = jsonObject(row);
    if (typeof rule !== 'string' || typeof name !== 'string' || typeof state !== 'string' || typeof at !== 'number')
      throw new Error('Invalid home rule run');
    const codes: unknown[] = Array.isArray(outcomes) ? outcomes : [];
    const told = (Array.isArray(steps) ? steps : []).map((step, index) => {
      const { app, name: device } = jsonObject(step);
      const code = state === 'unreachable' ? 'unreachable' : String(codes[index] ?? 'unconfirmed');
      return { app: String(app), name: String(device).slice(0, 80), code };
    });
    return { rule, name, state, at, steps: told };
  });
  return rows.sort((a, b) => a.at - b.at);
}
