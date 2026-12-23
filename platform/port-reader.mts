import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { PortListener } from './health-monitor.mts';

const maxResponse = 8 * 1024 * 1024;

function validListener(value: unknown): value is PortListener {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    (row.protocol === 'TCP' || row.protocol === 'UDP') &&
    typeof row.pid === 'number' &&
    Number.isSafeInteger(row.pid) &&
    row.pid >= 0 &&
    typeof row.port === 'number' &&
    Number.isInteger(row.port) &&
    row.port >= 0 &&
    row.port <= 65535 &&
    typeof row.loopback === 'boolean'
  );
}

export function parsePortListeners(response: string): PortListener[] {
  const rows: unknown = JSON.parse(response);
  if (!Array.isArray(rows) || !rows.every(validListener)) throw new Error('Invalid port ownership response');
  return rows;
}

interface Pending {
  id: string;
  promise: Promise<PortListener[]>;
  resolve: (rows: PortListener[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// A private, demand-driven child: no periodic work of its own, no cached
// ownership decisions, and at most one request in flight. A broken exchange
// discards the entire child so a late response cannot satisfy a later request.
export class PortReader {
  readonly #launch: () => ChildProcessWithoutNullStreams;
  readonly #timeout: number;
  #child: ChildProcessWithoutNullStreams | null = null;
  #pending: Pending | null = null;
  #closed = false;

  constructor(executable: string, args: readonly string[] = ['--ports-serve'], timeout = 5000) {
    this.#launch = () => spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.#timeout = timeout;
  }

  #discard(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (this.#child !== child) return;
    this.#child = null;
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill();
  }

  #connect(): ChildProcessWithoutNullStreams {
    const child = this.#launch();
    this.#child = child;
    let response = '';
    const fail = (error: Error) => this.#discard(child, error);
    child.on('error', fail);
    child.on('exit', () => fail(new Error('Port ownership helper exited')));
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    child.stderr.resume();
    child.stdout.on('end', () => fail(new Error('Port ownership helper closed its output')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.#child !== child) return;
      const pending = this.#pending;
      if (!pending || response.length + chunk.length > maxResponse) {
        fail(new Error('Unexpected port ownership response'));
        return;
      }
      response += chunk;
      const end = response.indexOf('\n');
      if (end === -1) return;
      if (end !== response.length - 1) {
        fail(new Error('Unexpected port ownership response framing'));
        return;
      }
      let rows: PortListener[];
      try {
        const prefix = pending.id + ' ';
        if (!response.startsWith(prefix)) throw new Error('Response does not match request');
        rows = parsePortListeners(response.slice(prefix.length));
      } catch {
        fail(new Error('Invalid port ownership response'));
        return;
      }
      response = '';
      this.#pending = null;
      clearTimeout(pending.timer);
      pending.resolve(rows);
    });
    return child;
  }

  read(): Promise<PortListener[]> {
    if (this.#closed) return Promise.reject(new Error('Port ownership reader is closed'));
    if (this.#pending) return this.#pending.promise;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#child ?? this.#connect();
    } catch (error) {
      return Promise.reject(error);
    }
    let resolve!: Pending['resolve'];
    let reject!: Pending['reject'];
    const promise = new Promise<PortListener[]>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const id = randomUUID().replaceAll('-', '');
    const timer = setTimeout(() => this.#discard(child, new Error('Port ownership request timed out')), this.#timeout);
    this.#pending = { id, promise, resolve, reject, timer };
    try {
      child.stdin.write('ports ' + id + '\n', error => {
        if (error) this.#discard(child, error);
      });
    } catch (error) {
      this.#discard(child, error instanceof Error ? error : new Error('Port ownership request failed'));
    }
    return promise;
  }

  close(): void {
    this.#closed = true;
    if (this.#child) this.#discard(this.#child, new Error('Port ownership reader is closed'));
  }
}
