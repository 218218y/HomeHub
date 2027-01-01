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
// looked up in the cloud only after one of them had to act, and so are the schedules that all computers share. The
// applications on this computer tell of the others.

type Rule = { id: string; revision: number; value: HomeRule };
type Rules = {
  view(): { connected: boolean; rules: readonly Rule[] };
  runs(): Promise<unknown>;
  now(): number;
};
/** What an application on this computer tells about its schedules, through the Hub. */
export type ScheduleReport = {
  results: { id: string; title: string; unit: string; device: string; at: number; code: string | null }[];
  /** The schedules that all the computers of the home have, so that one of them had to carry each out. */
  expected: {
    id: string;
    title: string;
    devices: { unit: string; device: string }[];
    version: string;
    when: TimeTrigger[];
    /** When it was last carried out, if the application itself is told of it. Otherwise the cloud knows. */
    last?: number | null;
  }[];
};
type Expected = ScheduleReport['expected'][number];
type Due = { app: RuleApp; key: string; schedule: Expected; times: number[]; results: ScheduleReport['results'] };
export interface WatchServices {
  rules: Rules;
  /** Null while the application does not run on this computer. */
  report(app: RuleApp): Promise<ScheduleReport | null>;
  /** What became of the shared schedules of climate and lighting since a moment, oldest first. */
  dispatches(since: number): Promise<unknown>;
  /** How many computers of the home come before this one. */
  rank(): number;
  happened(occurrence: Occurrence): void;
  storage: { read(): Promise<unknown>; write(value: unknown): Promise<void> };
}
type Known = { version: string; from: number };
type Definition = {
  key: string;
  version: string;
  when: readonly (TimeTrigger | RestTrigger)[];
  late: number;
  only?: Condition[];
};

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
/** Why no computer asked for a permit, as this one wrote it down. */
const reasons = new Set(['conflict', 'unsupported', 'superseded']);
/** The cloud tells no more than this many at a time. */
const dispatchLimit = 2000;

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
    for (const one of when) {
      let at = nextTime(one, Math.max(known.from, now - 7 * day));
      for (; at !== null && at <= until; at = nextTime(one, at + 1)) if (!excluded(only, at)) found.push(at);
    }
    return found.sort((a, b) => a - b);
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
      const times = this.#due({ key, version: String(revision), when: [when], late: windowOf(value), only }, now);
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
    const due: Due[] = [];
    for (const app of keeps) {
      // An application that does not answer is told of by its own condition.
      const report = await this.#services.report(app).catch(() => null);
      if (report) due.push(...this.#application(app, report, now));
    }
    const since = Math.min(...due.flatMap(({ times }) => times));
    if (since !== Infinity && this.#services.rules.view().connected)
      this.#judge(due, dispatchRows(await this.#services.dispatches(since)));
  }

  /** What no computer wrote down was not carried out, unless this one knows of a reason. */
  #judge(due: readonly Due[], { found, until }: ReturnType<typeof dispatchRows>) {
    for (const { app, key, schedule, times, results } of due)
      for (const at of times.filter(at => at < until)) {
        const told = schedule.devices.map(({ unit, device }) => {
          const here = results.find(
            result => result.id === schedule.id && result.unit === unit && result.at === at,
          )?.code;
          const code = found.get(dispatchKey(app, unit, at)) ?? (here && reasons.has(here) ? here : 'unserved');
          return { app, name: device, code };
        });
        const judged = told.filter(({ code }) => code !== 'superseded');
        const failed = judged.filter(({ code }) => code !== 'verified');
        const nobody = failed.length === told.length && failed.every(({ code }) => code === 'unserved');
        const code = nobody ? 'unserved' : failed.length ? verdict(failed, judged.length) : null;
        if (judged.length)
          this.#services.happened({ key, app, title: schedule.title, at, steps: nobody ? [] : failed, code });
        this.#settle(key, at);
      }
  }

  /** Tells what the application knows, and answers what only the cloud does. */
  #application(app: RuleApp, { results, expected }: ScheduleReport, now: number): Due[] {
    const { happened, rank } = this.#services;
    const shared = new Set(expected.filter(({ last }) => last === undefined).map(({ id }) => id));
    const occurrences = new Map<string, ScheduleReport['results']>();
    for (const result of results) {
      const key = [result.at, result.id].join(' ');
      occurrences.set(key, [...(occurrences.get(key) ?? []), result]);
    }
    for (const group of [...occurrences.values()].sort((a, b) => a[0]!.at - b[0]!.at)) {
      const { id, title, at } = group[0]!;
      const hint = shared.has(id);
      // Another computer of the home does what this one could not. Only the first one has to be there.
      const alone = !hint && rank() === 0;
      const judged = group.filter(({ code }) => code !== 'superseded' && (!code || alone || !absent.has(code)));
      const failed = judged.filter(({ code }) => code !== null);
      if (!judged.length) continue;
      const steps = failed.map(({ device, code }) => ({ app, name: device, code: code! }));
      const missed = failed.length === judged.length && failed.every(({ code }) => code === 'missed');
      happened({
        ...{ key: `schedule ${app} ${id}`, app, title, at, steps: missed ? [] : steps },
        code: missed ? 'computerOff' : failed.length ? verdict(failed, judged.length) : null,
        hint,
      });
    }
    const prefix = `schedule ${app} `;
    this.#forget(
      prefix,
      expected.map(({ id }) => prefix + id),
    );
    return expected.flatMap(schedule => {
      const { id, title, version, when, last } = schedule;
      const key = prefix + id;
      const times = this.#due({ key, version, when, late: minute }, now);
      if (last === undefined) return times.length ? [{ app, key, schedule, times, results }] : [];
      for (const at of times) {
        if (last === null || last < at - 10_000) happened({ key, app, title, at, steps: [], code: 'missed' });
        this.#settle(key, at);
      }
      return [];
    });
  }
}

const dispatchKey = (app: string, unit: string, at: number) => [app, unit, Math.floor(at / minute)].join(' ');
/** The code of every device and minute. A list that was cut short says nothing of its last minute and what follows. */
function dispatchRows(input: unknown) {
  if (!Array.isArray(input)) throw new Error('Invalid schedule results');
  const found = new Map<string, string>();
  let until = Infinity;
  for (const row of input) {
    const { adapter, device, at, outcome } = jsonObject(row);
    if (
      typeof adapter !== 'string' ||
      typeof device !== 'string' ||
      typeof at !== 'number' ||
      typeof outcome !== 'string'
    )
      throw new Error('Invalid schedule result');
    found.set(dispatchKey(adapter, device, at), outcome === 'unknown' ? 'unconfirmed' : outcome);
    if (input.length >= dispatchLimit) until = at;
  }
  return { found, until };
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
