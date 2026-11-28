import { setTimeout as delay } from 'node:timers/promises';

export function rejected(message: string): Error & { expose: true } {
  return Object.assign(new Error(message), { expose: true as const });
}

export class OperationCoordinator {
  readonly #owners = new Map<string, string>();
  readonly #held: (component: string) => boolean;
  #closing = false;

  constructor(held: (component: string) => boolean) {
    this.#held = held;
  }

  get closing(): boolean { return this.#closing; }

  get hasMaintenance(): boolean {
    return [...this.#owners.values()].some(action => action !== 'reconcile');
  }

  inMaintenance(component: string): boolean {
    const owner = this.#owners.get(component);
    return owner !== undefined && owner !== 'reconcile';
  }

  canReconcile(component: string): boolean {
    return !this.#closing && !this.#held(component) && !this.#owners.has(component);
  }

  async run<T>(components: readonly string[], action: string, task: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 32000;
    if (action !== 'reconcile') {
      while (!this.#closing && !components.some(this.#held) && Date.now() < deadline &&
        components.some(component => this.#owners.get(component) === 'reconcile')) await delay(100);
    }
    if (components.some(this.#held)) throw rejected('Restore recovery is required for this component.');
    if (this.#closing || components.some(component => this.#owners.has(component))) throw rejected('Component is busy');
    for (const component of components) this.#owners.set(component, action);
    try { return await task(); }
    finally {
      for (const component of components) this.#owners.delete(component);
    }
  }

  beginShutdown(): void {
    if (this.#closing || this.hasMaintenance) throw rejected('Component is busy');
    this.#closing = true;
  }

  async waitForIdle(): Promise<void> {
    while (this.#owners.size) await delay(100);
  }
}
