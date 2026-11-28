import type { WebSocket } from "ws";
import type { ServerEvent, User, Viewer } from "@collab/shared";
import { LocalBus, type Bus } from "./bus.ts";
import { metrics } from "../metrics.ts";

/**
 * Who is connected, and who is looking at which board.
 *
 * Fans events out to the sockets of a board's viewers or of a user. Sockets
 * on this instance are delivered to directly; the bus (see bus.ts) carries
 * the same events to other instances, which deliver them to theirs.
 *
 * Presence spans instances: each instance announces its own viewers of a
 * board, and everyone shows the union. Announcements are renewed every
 * PRESENCE_RENEW_MS and forgotten after PRESENCE_TTL_MS, so an instance that
 * dies doesn't leave its viewers on everyone's screens.
 */

const PRESENCE_RENEW_MS = 15_000;
const PRESENCE_TTL_MS = 45_000;

type BusMessage =
  | { kind: "event"; event: ServerEvent }
  | { kind: "presence"; instance: string; viewers: Viewer[] }
  | { kind: "presence_query"; instance: string }
  | { kind: "drop" };

interface RemotePresence {
  viewers: Viewer[];
  at: number;
}

export class Hub {
  #sockets = new Map<WebSocket, { user: User; boardId: string | null; cardId: string | null }>();
  #byUser = new Map<string, Set<WebSocket>>();
  #byBoard = new Map<string, Set<WebSocket>>();
  /** Board subscriptions on the bus, resolving once they're active. */
  #boardReady = new Map<string, Promise<void>>();
  /** Other instances' viewers, per board, per instance. */
  #remote = new Map<string, Map<string, RemotePresence>>();
  #timer: ReturnType<typeof setInterval>;

  constructor(readonly bus: Bus = new LocalBus()) {
    this.#timer = setInterval(() => this.#renewPresence(), PRESENCE_RENEW_MS);
    this.#timer.unref();
  }

  add(socket: WebSocket, user: User): void {
    this.#sockets.set(socket, { user, boardId: null, cardId: null });
    if (addTo(this.#byUser, user.id, socket)) {
      this.bus
        .subscribe(`user:${user.id}`, (m) => this.#onUserMessage(user.id, m as BusMessage))
        .catch(() => {}); // logged by the bus; board-list updates also arrive on reload
    }
    metrics.sockets.set(this.#sockets.size);
  }

  /** Forgets a socket (on disconnect), updating presence for its board. */
  remove(socket: WebSocket): void {
    const entry = this.#sockets.get(socket);
    if (!entry) return;
    this.#leave(socket);
    if (removeFrom(this.#byUser, entry.user.id, socket)) {
      this.bus.unsubscribe(`user:${entry.user.id}`);
    }
    this.#sockets.delete(socket);
    metrics.sockets.set(this.#sockets.size);
  }

  /**
   * Subscribes a socket to a board, replacing any board it had open.
   * Resolves once this instance hears the board's changes from every
   * instance, so a snapshot read after it can't miss one (including when
   * another socket here started the subscription and it's still pending).
   */
  open(socket: WebSocket, boardId: string): Promise<void> {
    const entry = this.#sockets.get(socket);
    if (!entry) return Promise.resolve();
    if (entry.boardId !== boardId) {
      this.#leave(socket);
      entry.boardId = boardId;
      entry.cardId = null;
      if (addTo(this.#byBoard, boardId, socket)) {
        const ready = this.bus.subscribe(`board:${boardId}`, (m) =>
          this.#onBoardMessage(boardId, m as BusMessage),
        );
        this.#boardReady.set(boardId, ready);
        // Once subscribed, ask the other instances who's there (they answer
        // with presence; asking earlier could miss the answers).
        ready
          .then(() =>
            this.#publish(boardId, { kind: "presence_query", instance: this.bus.instanceId }),
          )
          .catch(() => {}); // the caller sees the failure through the returned promise
      }
      this.#presenceChanged(boardId);
    }
    return this.#boardReady.get(boardId) ?? Promise.resolve();
  }

  /** Unsubscribes a socket from a board, if that's the board it has open. */
  close(socket: WebSocket, boardId: string): void {
    if (this.#sockets.get(socket)?.boardId === boardId) this.#leave(socket);
  }

  /** Records which card a viewer has open, if they're viewing that board. */
  focus(socket: WebSocket, boardId: string, cardId: string | null): void {
    const entry = this.#sockets.get(socket);
    if (!entry || entry.boardId !== boardId || entry.cardId === cardId) return;
    entry.cardId = cardId;
    this.#presenceChanged(boardId);
  }

  /** Unsubscribes everyone, on every instance, from a board that no longer exists. */
  dropBoard(boardId: string): void {
    this.#publish(boardId, { kind: "drop" });
    this.#dropLocal(boardId);
  }

  /** Sends to everyone viewing a board, except `except` (usually the requester). */
  toBoard(boardId: string, event: ServerEvent, except?: WebSocket): void {
    send(this.#byBoard.get(boardId), event, except);
    this.#publish(boardId, { kind: "event", event });
  }

  /** Sends to every socket a user has open, except `except`. */
  toUser(userId: string, event: ServerEvent, except?: WebSocket): void {
    send(this.#byUser.get(userId), event, except);
    this.bus.publish(`user:${userId}`, { kind: "event", event } satisfies BusMessage);
    metrics.busPublished.inc();
  }

  /**
   * Everyone viewing a board, on any instance, once per person however many
   * tabs they have, with the cards they have open across those tabs.
   */
  viewers(boardId: string): Viewer[] {
    const now = Date.now();
    const people = new Map<string, Viewer>();
    const merge = (v: Viewer) => {
      const viewer = people.get(v.userId) ?? { ...v, cardIds: [] };
      for (const cardId of v.cardIds) {
        if (!viewer.cardIds.includes(cardId)) viewer.cardIds.push(cardId);
      }
      people.set(v.userId, viewer);
    };
    this.#localViewers(boardId).forEach(merge);
    for (const presence of this.#remote.get(boardId)?.values() ?? []) {
      if (now - presence.at < PRESENCE_TTL_MS) presence.viewers.forEach(merge);
    }
    return [...people.values()];
  }

  /** Stops timers and leaves the bus (shutdown). */
  stop(): void {
    clearInterval(this.#timer);
  }

  // ---- internals ---------------------------------------------------------

  #localViewers(boardId: string): Viewer[] {
    const people = new Map<string, Viewer>();
    for (const socket of this.#byBoard.get(boardId) ?? []) {
      const entry = this.#sockets.get(socket);
      if (!entry) continue;
      const viewer = people.get(entry.user.id) ?? {
        userId: entry.user.id,
        displayName: entry.user.displayName,
        cardIds: [],
      };
      if (entry.cardId && !viewer.cardIds.includes(entry.cardId)) viewer.cardIds.push(entry.cardId);
      people.set(entry.user.id, viewer);
    }
    return [...people.values()];
  }

  #leave(socket: WebSocket): void {
    const entry = this.#sockets.get(socket);
    if (!entry?.boardId) return;
    const boardId = entry.boardId;
    entry.boardId = null;
    entry.cardId = null;
    const last = removeFrom(this.#byBoard, boardId, socket);
    this.#presenceChanged(boardId);
    if (last) {
      this.bus.unsubscribe(`board:${boardId}`);
      this.#boardReady.delete(boardId);
      this.#remote.delete(boardId);
    }
  }

  #dropLocal(boardId: string): void {
    for (const socket of this.#byBoard.get(boardId) ?? []) {
      const entry = this.#sockets.get(socket);
      if (entry) {
        entry.boardId = null;
        entry.cardId = null;
      }
    }
    if (this.#byBoard.delete(boardId)) this.bus.unsubscribe(`board:${boardId}`);
    this.#boardReady.delete(boardId);
    this.#remote.delete(boardId);
  }

  /** Our viewers of a board changed: tell the other instances and our sockets. */
  #presenceChanged(boardId: string): void {
    this.#announce(boardId);
    this.#sendPresence(boardId);
  }

  #announce(boardId: string): void {
    this.#publish(boardId, {
      kind: "presence",
      instance: this.bus.instanceId,
      viewers: this.#localViewers(boardId),
    });
  }

  #sendPresence(boardId: string): void {
    send(this.#byBoard.get(boardId), {
      type: "presence",
      boardId,
      viewers: this.viewers(boardId),
    });
  }

  #renewPresence(): void {
    const now = Date.now();
    for (const boardId of this.#byBoard.keys()) {
      this.#announce(boardId);
      // Forget instances that stopped renewing (crashed), and tell our viewers.
      const remote = this.#remote.get(boardId);
      let expired = false;
      for (const [instance, presence] of remote ?? []) {
        if (now - presence.at >= PRESENCE_TTL_MS) {
          remote!.delete(instance);
          expired = true;
        }
      }
      if (expired) this.#sendPresence(boardId);
    }
  }

  #publish(boardId: string, message: BusMessage): void {
    this.bus.publish(`board:${boardId}`, message);
    metrics.busPublished.inc();
  }

  #onBoardMessage(boardId: string, message: BusMessage): void {
    metrics.busReceived.inc();
    switch (message.kind) {
      case "event":
        send(this.#byBoard.get(boardId), message.event);
        return;
      case "presence": {
        const remote = this.#remote.get(boardId) ?? new Map<string, RemotePresence>();
        const before = JSON.stringify(remote.get(message.instance)?.viewers ?? []);
        if (message.viewers.length === 0) remote.delete(message.instance);
        else remote.set(message.instance, { viewers: message.viewers, at: Date.now() });
        this.#remote.set(boardId, remote);
        // Renewals that change nothing don't need re-sending to browsers.
        if (JSON.stringify(message.viewers) !== before) this.#sendPresence(boardId);
        return;
      }
      case "presence_query":
        if (message.instance !== this.bus.instanceId) this.#announce(boardId);
        return;
      case "drop":
        this.#dropLocal(boardId);
        return;
    }
  }

  #onUserMessage(userId: string, message: BusMessage): void {
    metrics.busReceived.inc();
    if (message.kind === "event") send(this.#byUser.get(userId), message.event);
  }
}

/** Adds to a set in a map; returns whether the set was new (first entry). */
function addTo<K, V>(map: Map<K, Set<V>>, key: K, value: V): boolean {
  const existing = map.get(key);
  if (existing) {
    existing.add(value);
    return false;
  }
  map.set(key, new Set([value]));
  return true;
}

/** Removes from a set in a map; returns whether that emptied it (last entry). */
function removeFrom<K, V>(map: Map<K, Set<V>>, key: K, value: V): boolean {
  const set = map.get(key);
  if (!set?.delete(value)) return false;
  if (set.size === 0) {
    map.delete(key);
    return true;
  }
  return false;
}

function send(sockets: Set<WebSocket> | undefined, event: ServerEvent, except?: WebSocket): void {
  if (!sockets) return;
  const data = JSON.stringify(event); // serialize once for all recipients
  for (const socket of sockets) {
    if (socket !== except && socket.readyState === socket.OPEN) {
      socket.send(data);
      metrics.eventsSent.inc({ type: event.type });
    }
  }
}
