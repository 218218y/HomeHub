import { automaticBackups, backupPolicy, freeMiB } from './backup-policy.mts';
import { backupRoot, manageBackups } from './backup-store.mts';
import type { Incidents } from './incidents.mts';
import { data } from './paths.mts';
import type { ComponentId, Registry } from './runtime-contract.mts';

const hour = 3_600_000;
const checkEvery = 60_000;

export interface BackupStatus {
  status: string;
  nextAt?: string;
  lastBackupId?: string;
  removed?: number;
}

export interface BackupServices {
  registry: Registry;
  components: readonly ComponentId[];
  incidents: Pick<Incidents, 'failed' | 'succeeded'>;
  /** Installations and other maintenance finish before a snapshot starts. */
  busy(): boolean;
  installed(): Promise<boolean>;
  maintain(task: () => Promise<unknown>): Promise<unknown>;
}

/** Backs up all applications when the last automatic backup is older than backup-policy.json allows. */
export class AutomaticBackup {
  readonly #services: BackupServices;
  #policy: ReturnType<typeof backupPolicy> | undefined;
  #status: BackupStatus = { status: 'disabled' };
  #running = false;
  #next = 0;

  constructor(services: BackupServices) {
    this.#services = services;
  }

  get status(): BackupStatus {
    return this.#status;
  }

  /** Throws when the policy is invalid; automatic backups stay off. */
  configure(policy: unknown): void {
    try {
      this.#policy = backupPolicy(policy);
    } catch (error) {
      this.#status = { status: 'invalidPolicy' };
      throw error;
    }
    if (this.#policy) this.#status = { status: 'waiting' };
  }

  async tick(): Promise<void> {
    const policy = this.#policy;
    if (!policy || this.#running || this.#next > Date.now()) return;
    this.#next = Date.now() + checkEvery;
    this.#running = true;
    try {
      const [{ date: latest } = {}] = await automaticBackups(backupRoot);
      const next = latest && latest + policy.intervalHours * hour;
      if (next !== undefined && next > Date.now()) {
        this.#status = { status: 'scheduled', nextAt: new Date(next).toISOString() };
        return;
      }
      if ((await freeMiB(data)) < policy.minimumFreeMiB) {
        this.#status = { status: 'insufficientSpace' };
        return;
      }
      if (this.#services.busy() || !(await this.#services.installed())) {
        this.#next = Date.now() + 5000;
        return;
      }
      await this.#services.maintain(() => this.#save(policy));
    } catch (error) {
      this.#status = { status: 'failed' };
      this.#services.incidents.failed('system', 'backup-auto', error);
    } finally {
      this.#running = false;
    }
  }

  #save(policy: NonNullable<ReturnType<typeof backupPolicy>>) {
    const { registry, components, incidents } = this.#services;
    return manageBackups(async backups => {
      this.#status = { status: 'running' };
      const saved = await backups.create(registry, [...components], false, true);
      const removed = await backups.prune(policy.keep);
      incidents.succeeded('system', 'backup-auto', 0);
      this.#status = {
        status: 'scheduled',
        lastBackupId: saved.id,
        removed: removed.length,
        nextAt: new Date(Date.parse(saved.createdAt) + policy.intervalHours * hour).toISOString(),
      };
    });
  }
}
