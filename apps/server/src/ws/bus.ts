import { randomUUID } from "node:crypto";
import { createClient } from "redis";

/**
 * How server instances tell each other about things their sockets need to
 * hear: board changes, board-list updates, presence, cursors, logouts.
 *
 * Each instance delivers to its own sockets directly; the bus only carries
 * messages to *other* instances, which deliver them to theirs. So a single
 * instance behaves exactly as before, and a message is never delivered twice
 * by the instance that sent it.
 *
 * Channels are per board ("board:<id>") and per user ("user:<id>"); an
 * instance subscribes only to the boards and users it has sockets for.
 * Delivery is best-effort and unordered across instances, which the protocol
 * already copes with (revisions order board changes; card text is a CRDT).
 */
export interface Bus {
  /** Identifies this instance; messages it sent come back to nobody here. */
  readonly instanceId: string;
  publish(channel: string, payload: unknown): void;
  /**
   * Starts delivering a channel's messages to `handler`. Resolves once the
   * subscription is active, i.e. messages published from then on will
   * arrive (immediately for in-process buses; after Redis confirms it).
   */
  subscribe(channel: string, handler: (payload: unknown) => void): Promise<void>;
  unsubscribe(channel: string): void;
  close(): Promise<void>;
}

/** A single instance: there's nobody else to tell. */
export class LocalBus implements Bus {
  readonly instanceId = randomUUID();
  publish(): void {}
  subscribe(): Promise<void> {
    return Promise.resolve();
  }
  unsubscribe(): void {}
  async close(): Promise<void> {}
}

/**
 * Several instances in one process (tests): connect them to one network.
 * Delivery is asynchronous, like a real network.
 */
export class MemoryBusNetwork {
  #buses = new Set<MemoryBus>();

  connect(): MemoryBus {
    const bus = new MemoryBus(this);
    this.#buses.add(bus);
    return bus;
  }

  /** @internal */
  deliver(from: MemoryBus, channel: string, payload: unknown): void {
    const message = JSON.parse(JSON.stringify(payload)) as unknown; // no shared objects
    for (const bus of this.#buses) {
      if (bus !== from) queueMicrotask(() => bus.receive(channel, message));
    }
  }

  /** @internal */
  disconnect(bus: MemoryBus): void {
    this.#buses.delete(bus);
  }
}

export class MemoryBus implements Bus {
  readonly instanceId = randomUUID();
  #handlers = new Map<string, (payload: unknown) => void>();

  constructor(private readonly network: MemoryBusNetwork) {}

  publish(channel: string, payload: unknown): void {
    this.network.deliver(this, channel, payload);
  }
  subscribe(channel: string, handler: (payload: unknown) => void): Promise<void> {
    this.#handlers.set(channel, handler); // active right away
    return Promise.resolve();
  }
  unsubscribe(channel: string): void {
    this.#handlers.delete(channel);
  }
  /** @internal */
  receive(channel: string, payload: unknown): void {
    this.#handlers.get(channel)?.(payload);
  }
  async close(): Promise<void> {
    this.network.disconnect(this);
  }
}

type RedisClient = ReturnType<typeof createRedisClient>;
const createRedisClient = (url: string) => createClient({ url });

/** Instances talking through Redis pub/sub. */
export class RedisBus implements Bus {
  readonly instanceId = randomUUID();

  private constructor(
    private readonly pub: RedisClient,
    private readonly sub: RedisClient,
    private readonly onError: (err: unknown) => void,
  ) {}

  static async connect(url: string, onError: (err: unknown) => void = console.error) {
    const pub = createRedisClient(url);
    const sub = pub.duplicate();
    pub.on("error", onError);
    sub.on("error", onError);
    await Promise.all([pub.connect(), sub.connect()]);
    return new RedisBus(pub, sub, onError);
  }

  publish(channel: string, payload: unknown): void {
    const message = JSON.stringify({ from: this.instanceId, payload });
    this.pub.publish(channel, message).catch(this.onError);
  }

  subscribe(channel: string, handler: (payload: unknown) => void): Promise<void> {
    return this.sub
      .subscribe(channel, (raw) => {
        let message: { from?: unknown; payload?: unknown };
        try {
          message = JSON.parse(raw) as typeof message;
        } catch {
          return;
        }
        if (message.from !== this.instanceId) handler(message.payload);
      })
      .catch((err: unknown) => {
        this.onError(err);
        throw err;
      });
  }

  unsubscribe(channel: string): void {
    this.sub.unsubscribe(channel).catch(this.onError);
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
}
