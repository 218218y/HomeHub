import { isVersionPointer, sameVersion, stateId } from './component-state.mts';
import type { ComponentState, VersionPointer } from './component-state.mts';
import { rejected } from './operation-coordinator.mts';

type Phase = 'preparing' | 'quiesced';
type Hold = Readonly<{
  schema: 1;
  id: string;
  phase: Phase;
  active: VersionPointer;
  desired: ComponentState['desired'];
}>;
type Report = Readonly<{
  supported: 1;
  status: 'clear' | Phase | 'recovery-required';
  id?: string;
  desired?: ComponentState['desired'];
}>;

interface Dependencies {
  read(): Promise<unknown>;
  write(record: Hold): Promise<void>;
  remove(): Promise<void>;
  active(): Promise<ComponentState | null>;
  drain(): Promise<void>;
  assertFree(): Promise<void>;
}

function isHold(value: unknown): value is Hold {
  return (
    typeof value === 'object' &&
    value !== null &&
    'schema' in value &&
    value.schema === 1 &&
    'id' in value &&
    stateId(value.id) &&
    'phase' in value &&
    (value.phase === 'preparing' || value.phase === 'quiesced') &&
    'active' in value &&
    isVersionPointer(value.active) &&
    'desired' in value &&
    (value.desired === 'running' || value.desired === 'stopped')
  );
}

// Invoked under the supervisor's existing Lighting reservation. The journal
// represents a suspension of the installed process, before any source runtime
// can be handed hardware ownership.
export class LightingPreparation {
  readonly #actions: Dependencies;
  #record: Hold | null = null;
  #verified = false;
  #unreadable = false;

  constructor(actions: Dependencies) {
    this.#actions = actions;
  }

  get held(): boolean {
    return this.#unreadable || this.#record !== null;
  }

  get report(): Report {
    if (this.#unreadable) return { supported: 1, status: 'recovery-required' };
    if (!this.#record) return { supported: 1, status: 'clear' };
    const { phase, id, desired } = this.#record;
    return { supported: 1, status: phase === 'quiesced' && !this.#verified ? 'recovery-required' : phase, id, desired };
  }

  async load(): Promise<void> {
    this.#verified = false;
    try {
      const saved = await this.#actions.read();
      if (saved !== null && !isHold(saved)) throw new Error('Invalid Lighting preparation journal.');
      this.#record = saved;
      this.#unreadable = false;
    } catch {
      this.#unreadable = true;
    }
  }

  async #sameInstalledVersion(record: Hold): Promise<void> {
    const current = await this.#actions.active();
    if (!current || !sameVersion(current.active, record.active) || current.desired !== record.desired) {
      throw rejected('The installed Lighting version or desired state changed during preparation.');
    }
  }

  async prepare(id: string): Promise<Report> {
    if (!stateId(id)) throw rejected('Invalid Lighting preparation ID.');
    if (this.#unreadable || (this.#record && this.#record.id !== id)) {
      throw rejected('Another Lighting preparation must be recovered or released first.');
    }
    if (!this.#record) {
      const current = await this.#actions.active();
      if (!current) throw rejected('Lighting must be installed before preparing it.');
      const pending = { schema: 1, id, phase: 'preparing', active: current.active, desired: current.desired } as const;
      await this.#actions.write(pending);
      this.#record = pending;
    }
    this.#verified = false;
    const record = this.#record;
    await this.#sameInstalledVersion(record);
    await this.#actions.drain();
    await this.#actions.assertFree();
    await this.#sameInstalledVersion(record);
    const completed = { ...record, phase: 'quiesced' } as const;
    await this.#actions.write(completed);
    this.#record = completed;
    this.#verified = true;
    return this.report;
  }

  async release(id: string): Promise<Report> {
    if (this.#unreadable || !this.#record || this.#record.id !== id)
      throw rejected('Lighting preparation ID does not match.');
    this.#verified = false;
    await this.#sameInstalledVersion(this.#record);
    await this.#actions.assertFree();
    await this.#actions.remove();
    this.#record = null;
    return this.report;
  }
}
