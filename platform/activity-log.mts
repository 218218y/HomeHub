// The one log of what was done: a line per action from every component, and what Platform reports
// itself. A line holds fixed names, codes and identifiers only. Anything else is refused here, so an
// application cannot put a secret, an address or a device name in the file by mistake.
import type { ComponentId } from './runtime-contract.mts';

const levels = ['info', 'warn', 'error'] as const;
type Level = (typeof levels)[number];
export type Source = ComponentId | 'platform' | 'gateway' | 'go2rtc';

export interface Activity {
  level: Level;
  action: string;
  code: string;
  /** The same in every component that took part in one action of a person. */
  request?: string;
  /** Work that outlives its request: a Dreame command or run, or a maintenance operation. */
  run?: string;
  ms?: number;
  /** The line of code that a failure came from. */
  where?: string;
}

export interface ActivityEntry extends Activity {
  at: string;
  component: Source;
  /** Lines like this one that were left out before it. */
  skipped?: number;
}

interface Storage {
  size(): Promise<number>;
  append(text: string): Promise<void>;
  /** Moves the full file aside and drops the oldest one. */
  rotate(): Promise<void>;
  /** Oldest first. */
  read(): Promise<string[]>;
}

const actionName = /^(?:[A-Z]{3,7} )?[a-z/][A-Za-z0-9/:._-]{0,119}$/;
const codeName = /^[a-zA-Z][A-Za-z0-9.-]{0,63}$/;
const identifier = /^[a-f0-9]{32}$/;
const codePlace = /^[A-Za-z_][A-Za-z0-9._]{0,110}:\d{1,6}$/;
const lineLimit = 1024;
export const fileLimit = 2 * 1024 * 1024;
const pendingLimit = 500;
// A held joystick repeats one action many times a second. The first lines of a burst say enough.
const burst = 20;
const burstWindow = 10_000;

const id = (value: unknown) => (typeof value === 'string' ? value.toLowerCase().replaceAll('-', '') : '');

export function parseActivity(value: unknown): Activity | null {
  if (!value || typeof value !== 'object') return null;
  const { level, action, code, request, run, ms, where } = value as Record<string, unknown>;
  if (
    !levels.includes(level as Level) ||
    typeof action !== 'string' ||
    !actionName.test(action) ||
    typeof code !== 'string' ||
    !codeName.test(code)
  )
    return null;
  return {
    level: level as Level,
    action,
    code,
    ...(identifier.test(id(request)) && { request: id(request) }),
    ...(identifier.test(id(run)) && { run: id(run) }),
    ...(typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && { ms }),
    ...(typeof where === 'string' && codePlace.test(where) && { where }),
  };
}

export function parseActivityLine(line: string): Activity | null {
  if (line.length > lineLimit) return null;
  try {
    return parseActivity(JSON.parse(line));
  } catch {
    return null;
  }
}

export class ActivityLog {
  readonly #storage: Storage;
  readonly #outcome: (error?: unknown) => void;
  readonly #clock: () => number;
  readonly #bursts = new Map<string, { since: number; count: number; skipped: number }>();
  #pending: ActivityEntry[] = [];
  #writing: Promise<void> | undefined;
  #size: number | undefined;

  constructor(storage: Storage, outcome: (error?: unknown) => void = () => {}, clock: () => number = Date.now) {
    this.#storage = storage;
    this.#outcome = outcome;
    this.#clock = clock;
  }

  /** Never throws and never waits: what is being logged matters more than its line. Answers what was accepted. */
  record(component: Source, value: unknown): Activity | null {
    const activity = parseActivity(value);
    if (!activity) return null;
    const now = this.#clock();
    const skipped = this.#admit([component, activity.action, activity.code].join(' '), now);
    if (skipped === null) return activity;
    this.#pending.push({ at: new Date(now).toISOString(), component, ...activity, ...(skipped && { skipped }) });
    if (this.#pending.length > pendingLimit) this.#pending.shift();
    void this.flush();
    return activity;
  }

  flush(): Promise<void> {
    this.#writing ??= this.#write().then(saved => {
      this.#writing = undefined;
      // Recorded between the last look at the queue and here.
      if (saved && this.#pending.length) return this.flush();
    });
    return this.#writing;
  }

  async entries(): Promise<ActivityEntry[]> {
    const stored = (await this.#storage.read())
      .flatMap(text => text.split('\n'))
      .flatMap(line => {
        const activity = parseActivityLine(line);
        if (!activity) return [];
        const { at, component, skipped } = JSON.parse(line);
        return typeof at === 'string' && typeof component === 'string'
          ? [{ at, component: component as Source, ...activity, ...(typeof skipped === 'number' && { skipped }) }]
          : [];
      });
    return [...stored, ...this.#pending];
  }

  #admit(key: string, now: number): number | null {
    let current = this.#bursts.get(key);
    if (!current || now - current.since >= burstWindow || now < current.since) {
      const skipped = current?.skipped ?? 0;
      if (this.#bursts.size >= 256) this.#bursts.clear();
      current = { since: now, count: 1, skipped: 0 };
      this.#bursts.set(key, current);
      return skipped;
    }
    if (++current.count <= burst) return 0;
    current.skipped++;
    return null;
  }

  async #write(): Promise<boolean> {
    // Lines of the same moment are written together.
    await Promise.resolve();
    while (this.#pending.length) {
      const batch = [...this.#pending];
      const text = batch.map(entry => JSON.stringify(entry) + '\n').join('');
      try {
        this.#size ??= await this.#storage.size();
        if (this.#size && this.#size + text.length > fileLimit) {
          await this.#storage.rotate();
          this.#size = 0;
        }
        await this.#storage.append(text);
        this.#size += text.length;
      } catch (error) {
        // Kept, within the limit, for the next line that is recorded.
        this.#size = undefined;
        this.#outcome(error);
        return false;
      }
      const written = new Set(batch);
      this.#pending = this.#pending.filter(entry => !written.has(entry));
      this.#outcome();
    }
    return true;
  }
}
