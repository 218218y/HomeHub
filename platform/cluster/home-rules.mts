import { randomUUID } from 'node:crypto';
import {
  civil,
  holds,
  homeRule,
  inHours,
  limits,
  nextTime,
  type Condition,
  type HomeRule,
  type RuleApp,
  type Step,
  type Value,
} from '../home-rules-contract.mts';
import { isWorkday } from '../rest-days.mts';
import { isUuid, jsonObject, type ControlPlane } from './control-plane.mts';
import type { ScheduleReport } from './schedule-watch.mts';
import { isRevision } from './settings-replica.mts';
import type { SyncGate } from './sync-gate.mts';
import { rejected } from '../operation-coordinator.mts';
import { argument, type CommandHandlers } from '../supervisor-dispatch.mts';

// Carries out the rules of the home (shared/contracts/home-rules.mts). Every computer knows the rules and watches the
// devices on its own network; the cloud is asked only when a rule is about to act, so that one computer acts. An
// occurrence costs one question from each computer and one answer with the outcome.

type Api = Pick<
  ControlPlane,
  'homeRules' | 'homeRuleRuns' | 'changeHomeRule' | 'claimHomeRule' | 'finishHomeRule' | 'origin' | 'home'
>;
export type RuleDevice = { id: string; online: boolean | null; values: Record<string, Value> };
/** The devices, as the Hub of this computer reaches them. */
export interface RuleDevices {
  list(app: RuleApp): Promise<RuleDevice[]>;
  step(step: Step, only: 'check' | 'do'): Promise<string>;
}
export interface RuleServices {
  api(): Api | null;
  gate: Pick<SyncGate, 'due' | 'read'>;
  /** How many computers of the home come before this one. */
  rank(): number;
  devices: RuleDevices;
  failed(action: string, error: unknown): void;
  /** A rule was carried out here, and its outcome was written. */
  acted?(): void;
  /** Milliseconds since 1970, by the clock of this computer. */
  clock?(): number;
}
type Rule = { id: string; revision: number; value: HomeRule };
type Verdict = 'granted' | 'taken' | 'early' | 'changed' | 'late';
const verdicts: readonly unknown[] = ['granted', 'taken', 'early', 'changed', 'late'];
const outcomes = ['verified', 'sent', 'unconfirmed', 'rejected', 'unreachable', 'unsupported'];

/** Each computer lets the ones before it try first. */
const turn = 4_000;
/** From here on a rule acts on the devices that this computer reaches, even if some are missing. */
const patience = 30_000;
/**
 * How long after its moment a rule may still act; the cloud keeps to the same. Before Shabbat and holidays nobody can
 * make up for a network that was down, and the moment itself is at least half an hour before the sunset.
 */
export const windowOf = ({ when }: HomeRule) => (when.kind === 'rest' ? 20 * 60_000 : 150_000);
/** A computer counts the time by itself well enough for this long after the cloud told it. */
const measuredFor = 4 * 3_600_000;
/** This long before the end of the window it is told that nobody reached the devices. */
const farewell = 60_000;
/** What did not answer around Shabbat and holidays is tried again this often, until the end of the window. */
const again = 60_000;
/** The application of the cameras asks no more than two of them at a time, and refuses the others. */
const cameraLanes = 2;
/** How often the devices of the rules that watch are read, always from the memory of the application. */
const watchEvery = 10_000;
/** Readings that are further apart than this do not tell what happened between them. */
const silence = 90_000;
/** A rule that watches a device acts at most this often. The cloud keeps to the same. */
const rest = 600_000;

type Watch = { revision: number; seen: number; armed: boolean; since?: number; acted: number };
type Occurrence = { rule: Rule; at: number; permit: string };

/** Works on every step, side by side, and gives the answers in the order of the steps. */
async function together(steps: readonly Step[], work: (step: Step) => Promise<string>): Promise<string[]> {
  const answers: string[] = [];
  const one = async (index: number) => {
    answers[index] = await work(steps[index]!);
  };
  const cameras: number[] = [];
  const others: number[] = [];
  for (const [index, { app }] of steps.entries()) (app === 'camera' ? cameras : others).push(index);
  const lane = async () => {
    for (let next = cameras.shift(); next !== undefined; next = cameras.shift()) await one(next);
  };
  await Promise.all([...others.map(one), ...Array.from({ length: cameraLanes }, lane)]);
  return answers;
}

export class HomeRules {
  readonly #services: RuleServices;
  readonly #clock: () => number;
  #rules: Rule[] | null = null;
  /** The clock of the cloud less the clock of this computer. */
  #offset = 0;
  /** The time in the cloud at a moment of this process, which nobody sets forward or back. */
  #measured: { cloud: number; at: number } | null = null;
  readonly #waiting = new Map<string, Occurrence>();
  readonly #settled = new Map<string, number>();
  readonly #busy = new Set<string>();
  readonly #watches = new Map<string, Watch>();
  #watchAt = -Infinity;
  #runs: { at: number; rows: unknown } | null = null;

  constructor(services: RuleServices) {
    this.#services = services;
    this.#clock = services.clock ?? Date.now;
  }

  /** One pass, with every turn of the supervisor. It asks the cloud nothing unless something changed or is due. */
  async tick(): Promise<void> {
    const { api, gate, rank } = this.#services;
    const cloud = api();
    if (!cloud) return;
    // The gate reports a read that failed, and until the next one the rules that are known stay in force.
    if (gate.due('rules')) await gate.read('rules', () => this.#read(cloud)).catch(() => {});
    const now = this.#now();
    for (const rule of this.#rules ?? []) {
      const { when } = rule.value;
      if (!rule.value.enabled || when.kind === 'state') continue;
      const at = nextTime(when, now - windowOf(rule.value));
      if (at === null || at > now || this.#settled.get(rule.id) === at || this.#waiting.has(rule.id)) continue;
      this.#waiting.set(rule.id, { rule, at, permit: randomUUID() });
    }
    await this.#watch(now);
    for (const occurrence of this.#waiting.values())
      if (now >= occurrence.at + turn * rank()) void this.#act(cloud, occurrence);
  }

  #now() {
    return this.#clock() + this.#offset;
  }
  /** The time by the clock of the cloud. */
  now() {
    return this.#now();
  }
  /** How far the clock of this computer is ahead of the cloud now, in milliseconds. Null if it did not answer lately. */
  clockError() {
    const since = this.#measured ? performance.now() - this.#measured.at : Infinity;
    return since < measuredFor ? this.#clock() - (this.#measured!.cloud + since) : null;
  }

  async #read(api: Api) {
    const asked = this.#clock();
    const answer = jsonObject(await api.homeRules());
    if (!isRevision(answer.serverNow)) throw new Error('Invalid home rules clock');
    const rules = Object.entries(jsonObject(answer.rules)).flatMap(([id, input]): Rule[] => {
      const { value, revision } = jsonObject(input);
      if (!isUuid(id) || !isRevision(revision, 1)) throw new Error('Invalid home rule row');
      try {
        return [{ id, revision, value: homeRule(value) }];
      } catch {
        // Another computer may already know a kind of rule that this one does not. It is left to that computer.
        return [];
      }
    });
    const half = (this.#clock() - asked) / 2;
    this.#offset = answer.serverNow - (asked + half);
    this.#measured = { cloud: answer.serverNow + half, at: performance.now() };
    this.#adopt(rules);
    return true;
  }

  #adopt(rules: Rule[]) {
    this.#rules = rules;
    const current = new Map(rules.map(rule => [rule.id, rule]));
    for (const [id, { rule }] of this.#waiting)
      if (current.get(id)?.revision !== rule.revision && !this.#busy.has(id)) this.#waiting.delete(id);
    for (const [id, { revision }] of this.#watches)
      if (current.get(id)?.revision !== revision) this.#watches.delete(id);
    for (const id of this.#settled.keys()) if (!current.has(id)) this.#settled.delete(id);
  }

  async #list(app: RuleApp, known: Map<RuleApp, Promise<RuleDevice[]>>) {
    let list = known.get(app);
    if (!list) known.set(app, (list = this.#services.devices.list(app).catch(() => [])));
    return list;
  }
  async #value(
    { app, device, field }: { app: RuleApp; device: string; field: string },
    known: Map<RuleApp, Promise<RuleDevice[]>>,
  ) {
    const found = (await this.#list(app, known)).find(({ id }) => id === device);
    return found?.online ? found.values[field] : undefined;
  }

  /** Notices the moment in which a device begins to answer what a rule waits for. */
  async #watch(now: number) {
    if (Math.abs(now - this.#watchAt) < watchEvery) return;
    this.#watchAt = now;
    const known = new Map<RuleApp, Promise<RuleDevice[]>>();
    for (const rule of this.#rules ?? []) {
      const { when, enabled } = rule.value;
      if (!enabled || when.kind !== 'state') continue;
      const answer = holds(when, await this.#value(when, known));
      if (answer === null) continue;
      const watch = this.#watches.get(rule.id) ?? {
        revision: rule.revision,
        seen: -Infinity,
        armed: false,
        acted: -Infinity,
      };
      this.#watches.set(rule.id, watch);
      // What is already so when the watching begins, or after a silence, is where things stand and not an event.
      if (now - watch.seen > silence || now < watch.seen) {
        watch.armed = false;
        delete watch.since;
      }
      watch.seen = now;
      if (!answer) {
        watch.armed = true;
        delete watch.since;
      } else if (watch.armed) {
        watch.since ??= now;
        if (now - watch.since < when.minutes * 60_000 || now - watch.acted < rest) continue;
        watch.armed = false;
        watch.acted = now;
        this.#waiting.set(rule.id, { rule, at: now, permit: randomUUID() });
      }
    }
  }

  /** Null while a device that a condition asks about does not answer. */
  async #allowed(conditions: Condition[], now: number): Promise<boolean | null> {
    const known = new Map<RuleApp, Promise<RuleDevice[]>>();
    let allowed: boolean | null = true;
    for (const condition of conditions) {
      const answer =
        condition.kind === 'hours'
          ? inHours(condition, civil(now).time)
          : condition.kind === 'workdays'
            ? isWorkday(condition, now)
            : holds(condition, await this.#value(condition, known));
      if (answer === false) return false;
      if (answer === null) allowed = null;
    }
    return allowed;
  }

  /** What this computer can say about an occurrence now, or null to look again with the next turn. */
  async #state({ rule, at }: Occurrence): Promise<'running' | 'skipped' | 'unreachable' | null> {
    const { only, do: steps } = rule.value;
    const allowed = await this.#allowed(only, this.#now());
    if (allowed === false) return 'skipped';
    const { devices } = this.#services;
    const checks = allowed ? await together(steps, step => devices.step(step, 'check').catch(() => 'unreachable')) : [];
    const waited = this.#now() - at - turn * this.#services.rank();
    if (allowed) {
      const reached = checks.filter(check => check === 'verified').length;
      if (reached === steps.length || (reached && waited > patience)) return 'running';
    }
    return waited > windowOf(rule.value) - farewell ? 'unreachable' : null;
  }

  async #act(api: Api, occurrence: Occurrence) {
    const { rule, at, permit } = occurrence;
    if (this.#busy.has(rule.id)) return;
    this.#busy.add(rule.id);
    const settle = () => {
      this.#settled.set(rule.id, at);
      this.#waiting.delete(rule.id);
    };
    try {
      const state = await this.#state(occurrence);
      if (state === null) return;
      // A device that moved while its condition does not hold is no news, and nobody has to be asked about it.
      if (state === 'skipped' && rule.value.when.kind === 'state') return settle();
      const { date, time } = civil(at);
      const verdict = await api.claimHomeRule(rule.id, rule.revision, `${date}T${time}:00`, permit, state);
      if (!verdicts.includes(verdict)) throw new Error('Invalid home rule verdict');
      if ((verdict as Verdict) === 'early') return;
      settle();
      if (verdict === 'granted' && state === 'running')
        await this.#finish(api, permit, await this.#carryOut(rule.value, at));
      this.#services.acted?.();
    } catch (error) {
      // The same permit is shown again, so an answer that was lost gives the occurrence to this computer after all.
      if (this.#now() - at > windowOf(rule.value)) {
        settle();
        this.#services.failed('home-rule', error);
      }
    } finally {
      this.#busy.delete(rule.id);
    }
  }

  /** Every step once. No two steps of a rule name the same device. */
  perform(steps: readonly Step[]): Promise<string[]> {
    return together(steps, async step => {
      const outcome = await this.#services.devices.step(step, 'do').catch(() => 'unconfirmed');
      return outcomes.includes(outcome) ? outcome : 'unconfirmed';
    });
  }

  /** Around Shabbat and holidays a device that was told nothing yet, because it did not answer, is tried again. */
  async #carryOut(value: HomeRule, at: number): Promise<string[]> {
    const { do: steps, when } = value;
    const results = await this.perform(steps);
    const last = at + windowOf(value) - farewell;
    while (when.kind === 'rest' && results.includes('unreachable') && this.#now() + again < last) {
      await new Promise(resolve => setTimeout(resolve, again).unref());
      const missed = [...steps.keys()].filter(index => results[index] === 'unreachable');
      const answers = await this.perform(missed.map(index => steps[index]!));
      for (const [place, index] of missed.entries()) results[index] = answers[place]!;
    }
    return results;
  }

  async #finish(api: Api, permit: string, results: string[]) {
    for (const wait of [0, 2_000, 8_000]) {
      if (wait) await new Promise(resolve => setTimeout(resolve, wait).unref());
      try {
        await api.finishHomeRule(permit, results);
        return;
      } catch (error) {
        if (wait === 8_000) this.#services.failed('home-rule-outcome', error);
      }
    }
  }

  /** The rules as this computer knows them. Nobody is asked. */
  view() {
    const connected = this.#services.api() !== null && this.#rules !== null;
    return { connected, rules: this.#rules ?? [] };
  }

  /** What the rules did lately. The cloud is asked only here, when somebody looks. */
  async runs(): Promise<unknown> {
    const api = this.#services.api();
    if (api && (!this.#runs || Math.abs(this.#clock() - this.#runs.at) > 15_000)) {
      const rows = await api.homeRuleRuns();
      if (!Array.isArray(rows)) throw new Error('Invalid home rule runs');
      this.#runs = { at: this.#clock(), rows };
    }
    return this.#runs?.rows ?? [];
  }

  /** Writes a rule now, or says why it was not written. An empty value deletes it. */
  change(id: string, revision: number, input: unknown) {
    if (!isUuid(id) || !isRevision(revision)) throw new Error('Invalid home rule change');
    return this.#write(id, revision, input === null ? null : homeRule(input));
  }

  async #write(id: string, revision: number, value: HomeRule | null) {
    const api = this.#services.api();
    if (!api || !this.#rules) return { result: 'unavailable' as const };
    if (value && !revision && this.#rules.length >= limits.rules) return { result: 'full' as const };
    const answer = await api.changeHomeRule(id, value, revision).then(jsonObject, () => null);
    if (!answer) return { result: 'unavailable' as const };
    const row = answer.row === null ? null : jsonObject(answer.row);
    if (row && !isRevision(row.revision, 1)) throw new Error('Invalid home rule row');
    const others = this.#rules.filter(rule => rule.id !== id);
    this.#adopt(row ? [...others, { id, revision: row.revision as number, value: homeRule(row.value) }] : others);
    return { result: answer.conflict === true ? ('conflict' as const) : ('saved' as const) };
  }

  /** Carries out a rule at the wish of a person: without its conditions, and without a place in the log. */
  async run(id: string) {
    const rule = this.#rules?.find(rule => rule.id === id);
    if (!rule) return { result: 'missing' as const };
    return { result: 'done' as const, outcomes: await this.perform(rule.value.do) };
  }
}

/** The devices through the Hub on this computer, which speaks to every application as its own page does. */
export function hubDevices(port: number): RuleDevices & { report(app: RuleApp): Promise<ScheduleReport> } {
  async function ask(path: string, timeout: number, body?: unknown): Promise<unknown> {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/home-rules/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      headers: { 'x-homehub-client': 'rules', ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (response.ok) return response.json();
    await response.body?.cancel();
    throw new Error('The Hub did not answer');
  }
  return {
    async list(app: RuleApp) {
      const rows = await ask(app + '/devices', 12_000);
      if (!Array.isArray(rows)) throw new Error('Invalid devices');
      return rows as RuleDevice[];
    },
    async step({ app, device, set }: Step, only: 'check' | 'do') {
      return String(jsonObject(await ask('step', only === 'do' ? 60_000 : 20_000, { app, device, set, only })).outcome);
    },
    async report(app: RuleApp) {
      const answer = jsonObject(await ask(app + '/results', 20_000));
      if (!Array.isArray(answer.results) || !Array.isArray(answer.expected)) throw new Error('Invalid results');
      return answer as ScheduleReport;
    },
  };
}

/** What the Hub asks for on behalf of its pages. */
export function homeRuleCommands(rules: HomeRules): CommandHandlers<'rules'> {
  return {
    'home-rules': () => rules.view(),
    'home-rule-runs': () => rules.runs(),
    'home-rule-change': args => {
      try {
        return rules.change(argument(args, 0), Number(argument(args, 1)), JSON.parse(argument(args, 2)));
      } catch {
        throw rejected('Invalid home rule.');
      }
    },
    'home-rule-run': args => rules.run(argument(args, 0)),
  };
}
