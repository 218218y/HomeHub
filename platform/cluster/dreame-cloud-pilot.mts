import { productionDreamePilotDevice } from './control-plane.mts';
import { decodeDreameRun, dreameRunFence, simulateDreameHandoff, simulateDreameStage } from './dreame-lan.mts';
import type { DreameRun, LanApi } from './dreame-lan.mts';
import { optional, write } from '../paths.mts';

type Role = 'primary' | 'standby' | 'lose-ack';
type Context = { node: string; api: LanApi };
const device = productionDreamePilotDevice;

function pilotRole(value: unknown): Role | null {
  if (value === null || value === 'primary' || value === 'standby' || value === 'lose-ack') return value;
  throw new Error('Invalid Dreame cloud pilot role');
}

export class DreameCloudPilot {
  #file: string;
  #role: Role | null = null;
  #run: DreameRun | null = null;
  #state = 'disabled';
  #work: Promise<unknown> | null = null;
  #closed = false;
  #next = 0;
  #quiet = false;

  constructor(path: string) {
    this.#file = path;
  }

  async load() {
    try {
      this.#role = pilotRole(await optional(this.#file, null));
      if (this.#role) this.#state = 'waitingForApproval';
    } catch {
      this.#state = 'configurationError';
    }
  }

  status() {
    const run = this.#run;
    return {
      simulation: true,
      role: this.#role,
      state: this.#state,
      run: run && {
        id: run.runId,
        owner: run.owner,
        epoch: run.epoch,
        state: run.state,
        stage: run.stage,
        total: run.total,
        leaseUntil: run.leaseUntil,
      },
    };
  }

  async command(context: Context | null, operation?: string, argument?: string) {
    if (operation === 'status' && argument === undefined) return this.status();
    return this.#serial(async () => {
      if (operation === 'disable' && argument === undefined) {
        await write(this.#file, null);
        this.#role = null;
        this.#state = 'disabled';
        this.#run = null;
        return this.status();
      }
      if (!context) throw new Error('An approved connection to HomeHub Production is required');
      if (operation === 'enable' && argument) {
        const role = pilotRole(argument);
        // Confirm the owner delegated access to the reserved fixture before enabling polling.
        await this.#read(context);
        await write(this.#file, role);
        this.#role = role;
        this.#next = 0;
        this.#state = 'ready';
      } else if (operation === 'prepare' && (this.#role === 'primary' || this.#role === 'lose-ack')) {
        const result = await simulateDreameHandoff(context.api, device, operation, argument);
        this.#run = result.run;
        this.#state = 'ready';
      } else if (operation === 'cancel' && this.#role && argument === undefined) {
        const result = await simulateDreameHandoff(context.api, device, operation);
        this.#run = result.run;
        this.#state = 'ready';
      } else throw new Error('Invalid Dreame cloud pilot command');
      return this.status();
    });
  }

  tick(getContext: () => Context | null) {
    if (!this.#role || this.#closed || this.#work || performance.now() < this.#next) return;
    const context = getContext();
    if (!context) {
      this.#state = 'waitingForApprovalOrConnection';
      return;
    }
    const role = this.#role;
    return this.#serial(async () => {
      try {
        const current = await this.#read(context);
        this.#state = 'ready';
        this.#quiet = !current;
        if (!current) return;
        if (Date.parse(current.leaseUntil) <= Date.now()) {
          if (role !== 'standby' || (current.state !== 'ready' && current.state !== 'dispatching')) return;
          this.#run = decodeDreameRun(
            await context.api.dreameLanRun(device, {
              ...dreameRunFence(current),
              operation: 'claim',
            }),
          );
          // Read back the acquired lease on the next poll; a lost claim reply
          // never grants permission to begin.
          return;
        }
        if (current.owner !== context.node || current.state !== 'ready') return;
        if (role === 'primary' && current.stage > 0) {
          this.#run = decodeDreameRun(
            await context.api.dreameLanRun(device, {
              ...dreameRunFence(current),
              operation: 'release',
            }),
          );
          return;
        }
        this.#run = await simulateDreameStage(context.api, device, current, role !== 'lose-ack');
      } catch (error) {
        const http = error instanceof Error && 'status' in error ? error.status : null;
        this.#state =
          http === 401 || http === 403 ? 'waitingForApproval' : http === 404 ? 'migrationRequired' : 'retrying';
      } finally {
        // With no simulated run to drive the fixture is read once a minute instead of every turn.
        this.#next = performance.now() + (this.#state !== 'ready' ? 2500 : this.#quiet ? 300_000 : 0);
      }
    });
  }

  async close() {
    this.#closed = true;
    await this.#work?.catch(() => {});
  }

  async #read({ api }: Context) {
    const current = decodeDreameRun(await api.dreameLanRun(device, { operation: 'read' }));
    if (current) {
      this.#run = current;
      return current;
    }
    if (this.#run) {
      this.#run = decodeDreameRun(await api.dreameLanRun(device, { operation: 'read', runId: this.#run.runId }));
    }
    return null;
  }

  async #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#work) throw new Error('Dreame cloud pilot is busy');
    const work = (this.#work = task());
    try {
      return await work;
    } finally {
      this.#work = null;
    }
  }
}
