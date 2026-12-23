import { optional, write } from '../paths.mjs';
import { isUuid, jsonObject } from './control-plane.mts';
import { queued } from './dreame-run-protocol.mts';
import type { Pending, Role } from './dreame-run-protocol.mts';
import type { DreameScope } from './dreame-sync.mts';

export type LocalAuthority = {
  scope: DreameScope;
  node: string;
  request: string;
  phase: 'reserving' | 'local' | 'releasing';
};

/** What this computer must remember about coordinated runs after a restart. Every field is on disk first. */
export class RunStore {
  #role: Role | null = null;
  #roleChange: { target: Role | null } | null = null;
  #localAuthority: LocalAuthority | null = null;
  #pending: Pending | null = null;
  #last: string | null = null;
  readonly #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  get role() {
    return this.#role;
  }
  /** A role change that the engine has not confirmed yet. */
  get roleChange() {
    return this.#roleChange;
  }
  get localAuthority() {
    return this.#localAuthority;
  }
  /** A submission that the cloud has not confirmed yet. */
  get pending() {
    return this.#pending;
  }
  /** The last run this computer submitted or followed. */
  get last() {
    return this.#last;
  }

  /** Answers false when the files are not valid; this computer then has no role. */
  async load() {
    try {
      const role = await optional(this.#file, null);
      const local = await optional(this.#file + '.local-authority', null);
      if (local !== null) {
        const { scope, node, request, phase } = jsonObject(local);
        const binding = jsonObject(scope);
        if (
          !isUuid(node) ||
          !isUuid(request) ||
          !isUuid(binding.home) ||
          !isUuid(binding.device) ||
          typeof binding.origin !== 'string' ||
          typeof binding.floor !== 'string' ||
          (phase !== 'reserving' && phase !== 'local' && phase !== 'releasing')
        )
          throw new Error('Invalid Dreame local authority state');
        this.#localAuthority = {
          scope: { origin: binding.origin, home: binding.home, device: binding.device, floor: binding.floor },
          node,
          request,
          phase,
        };
      }
      const change = await optional(this.#file + '.role-change', null);
      if (change !== null) {
        const { target } = jsonObject(change);
        if (target !== null && target !== 'controller' && target !== 'executor')
          throw new Error('Invalid Dreame role change');
        this.#roleChange = { target };
      }
      const queue = jsonObject(await optional(this.#file + '.queue', { pending: null, last: null }));
      this.#pending = queue.pending === null ? null : queued(queue.pending);
      if (queue.last !== null && !isUuid(queue.last)) throw new Error('Invalid Dreame run cursor');
      this.#last = queue.last;
      if (role === 'controller' || role === 'executor') {
        this.#role = role;
      } else if (role !== null) return false;
      return true;
    } catch {
      this.#role = null;
      this.#roleChange = null;
      return false;
    }
  }

  async saveLocalAuthority(value: LocalAuthority | null) {
    await write(this.#file + '.local-authority', value);
    this.#localAuthority = value;
  }

  async beginRoleChange(target: Role | null) {
    const change = { target };
    if (!this.#roleChange || this.#roleChange.target !== target) await write(this.#file + '.role-change', change);
    this.#roleChange = change;
  }

  async finishRoleChange(target: Role | null) {
    await write(this.#file, target);
    await write(this.#file + '.role-change', null);
    this.#role = target;
    this.#roleChange = null;
  }

  async saveQueue(pending: Pending | null, last: string | null) {
    await write(this.#file + '.queue', { pending, last });
    this.#pending = pending;
    this.#last = last;
  }
}
