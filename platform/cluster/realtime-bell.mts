// Listens on the household's private Realtime channel. A "bell" is only a hint that something
// changed; the data is still read through the normal RPCs, so a missed or duplicate bell can delay a
// sync but never corrupt it. Everything here is therefore best effort and cheap when idle: one
// long-lived connection, one heartbeat every 25 seconds, no polling.
import tls from 'node:tls';
import { connectWebSocket, type Connection } from './websocket.mts';

export type BellConfig = {
  origin: string;
  publishableKey: string;
  home: string;
  token: () => string | null;
};

export type Connect = typeof connectWebSocket;
const scopePattern = /^[a-z][a-z-]{0,31}$/;
const heartbeatEvery = 25_000;
const heartbeatGrace = 10_000;

function socketAddress(origin: string, key: string) {
  const url = new URL(origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/realtime/v1/websocket';
  url.search = new URLSearchParams({ apikey: key, vsn: '1.0.0' }).toString();
  return url.href;
}

export class RealtimeBell {
  #config: BellConfig;
  #ring: (scope: string) => void;
  #connect: Connect;
  #connection: Connection | null = null;
  #timer: NodeJS.Timeout | null = null;
  #watchdog: NodeJS.Timeout | null = null;
  #stopped = true;
  #joined = false;
  #heard = -Infinity;
  #failures = 0;
  #joinedAt = 0;
  #ref = 0;
  #sentToken: string | null = null;
  #lastReason = 'idle';

  constructor(config: BellConfig, ring: (scope: string) => void, connect: Connect = connectWebSocket) {
    this.#config = config;
    this.#ring = ring;
    this.#connect = connect;
  }

  /** The last moment at which the connection was certainly alive, by performance.now. */
  get heard() {
    return this.#heard;
  }
  // A bell that has not been heard from recently is not trusted to announce anything.
  get healthy() {
    return this.#joined && performance.now() - this.#heard < heartbeatEvery + heartbeatGrace * 2;
  }
  status() {
    return { joined: this.#joined, healthy: this.healthy, failures: this.#failures, reason: this.#lastReason };
  }

  start() {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#schedule(0);
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#drop('stopped');
  }

  #topic() {
    return `realtime:home:${this.#config.home}`;
  }

  #schedule(delay: number) {
    if (this.#stopped) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#open();
    }, delay);
    this.#timer.unref();
  }

  // Jittered exponential backoff. A struggling project is left alone for up to two minutes.
  #backoff() {
    const base = Math.min(120_000, 2000 * 2 ** Math.min(this.#failures, 6));
    return base * (0.75 + Math.random() * 0.5);
  }

  #drop(reason: string) {
    this.#lastReason = reason;
    this.#joined = false;
    if (this.#watchdog) clearTimeout(this.#watchdog);
    this.#watchdog = null;
    const connection = this.#connection;
    this.#connection = null;
    connection?.close();
  }

  #lost(reason: string) {
    const stable = this.#joined && performance.now() - this.#joinedAt > 30_000;
    this.#drop(reason);
    this.#failures = stable ? 0 : this.#failures + 1;
    this.#schedule(this.#backoff());
  }

  #send(event: string, topic: string, payload: unknown, joinRef?: string) {
    const ref = String(++this.#ref);
    this.#connection?.send(JSON.stringify({ topic, event, payload, ref, ...(joinRef && { join_ref: joinRef }) }));
    return ref;
  }

  async #open() {
    if (this.#stopped || this.#connection) return;
    const token = this.#config.token();
    if (!token) {
      this.#schedule(5000);
      return;
    }
    let connection: Connection | null = null;
    try {
      const ca =
        process.platform === 'win32' && new URL(this.#config.origin).protocol === 'https:'
          ? [...tls.getCACertificates('default'), ...tls.getCACertificates('system')]
          : undefined;
      connection = await this.#connect(
        socketAddress(this.#config.origin, this.#config.publishableKey),
        {
          message: text => this.#receive(text, connection),
          close: reason => {
            if (connection && connection === this.#connection) this.#lost(reason);
          },
        },
        ca ? { ca } : {},
      );
    } catch (error) {
      this.#lastReason = error instanceof Error ? error.message.slice(0, 80) : 'connect';
      this.#failures++;
      this.#schedule(this.#backoff());
      return;
    }
    if (this.#stopped) {
      connection.close();
      return;
    }
    this.#connection = connection;
    this.#sentToken = token;
    this.#send(
      'phx_join',
      this.#topic(),
      {
        config: {
          broadcast: { self: false, ack: false },
          presence: { enabled: false },
          postgres_changes: [],
          private: true,
        },
        access_token: token,
      },
      String(this.#ref + 1),
    );
    this.#arm(15_000);
  }

  // One watchdog covers both the join and every heartbeat answer.
  #arm(delay: number) {
    if (this.#watchdog) clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => this.#lost('silent'), delay);
    this.#watchdog.unref();
  }

  #receive(text: string, from: Connection | null) {
    if (!from || from !== this.#connection) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    const { topic, event, payload } = message as { topic?: unknown; event?: unknown; payload?: unknown };
    this.#heard = performance.now();
    if (event === 'phx_error' || event === 'phx_close') {
      this.#lost(String(event));
      return;
    }
    if (event === 'phx_reply') {
      const status = payload && typeof payload === 'object' ? (payload as { status?: unknown }).status : null;
      if (topic === this.#topic() && !this.#joined) {
        if (status !== 'ok') {
          this.#lost('join-refused');
          return;
        }
        this.#joined = true;
        this.#joinedAt = performance.now();
        this.#lastReason = 'joined';
        // Anything may have changed while the connection was down.
        this.#ring('*');
        this.#beat();
      } else if (topic === 'phoenix') {
        if (status !== 'ok') {
          this.#lost('heartbeat-refused');
          return;
        }
        this.#beat();
      }
      return;
    }
    if (
      event === 'system' &&
      payload &&
      typeof payload === 'object' &&
      (payload as { status?: unknown }).status === 'error'
    ) {
      this.#lost('system-error');
      return;
    }
    if (event === 'broadcast' && topic === this.#topic() && payload && typeof payload === 'object') {
      const body = payload as { event?: unknown; payload?: unknown };
      if (body.event !== 'bell' || !body.payload || typeof body.payload !== 'object') return;
      const scope = (body.payload as { scope?: unknown }).scope;
      if (typeof scope === 'string' && scopePattern.test(scope)) this.#ring(scope);
    }
  }

  // Schedule the next heartbeat and require its answer in time.
  #beat() {
    if (this.#watchdog) clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      this.#watchdog = null;
      if (!this.#connection || this.#stopped) return;
      const token = this.#config.token();
      if (token && token !== this.#sentToken) {
        this.#sentToken = token;
        this.#send('access_token', this.#topic(), { access_token: token });
      }
      this.#send('heartbeat', 'phoenix', {});
      this.#arm(heartbeatGrace);
    }, heartbeatEvery);
    this.#watchdog.unref();
  }
}
