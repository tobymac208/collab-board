/**
 * Awareness: who is in a card and where their cursor is (phase 5b, replacing
 * y-protocols). Ephemeral: relayed, never stored.
 *
 * Each client owns one state (any JSON value, or null for "gone") with a
 * counter that goes up on every change, so a newer state always wins and a
 * stale one arriving late is ignored. A client re-sends its state every 15s;
 * states not heard from in 30s are dropped, which clears out tabs that
 * crashed or lost their connection without saying goodbye.
 */

/** Re-send our own state this often, so others know we're still here. */
const RENEW_MS = 15_000;
/** Forget others' states we haven't heard about for this long. */
const TIMEOUT_MS = 30_000;
const CHECK_MS = 3_000;

interface Meta {
  clock: number;
  lastUpdated: number;
}

export interface AwarenessChanges {
  added: number[];
  updated: number[];
  removed: number[];
}

type Listener = (changes: AwarenessChanges, origin: unknown) => void;

export class Awareness {
  readonly clientID: number;
  #states = new Map<number, unknown>();
  #meta = new Map<number, Meta>();
  #listeners = { change: new Set<Listener>(), update: new Set<Listener>() };
  #timer: unknown;

  /** `doc` only needs the client id: one awareness per document replica. */
  constructor(doc: { clientID: number }) {
    this.clientID = doc.clientID;
    this.setLocalState({});
    this.#timer = setInterval(() => this.#check(), CHECK_MS);
    (this.#timer as { unref?: () => void }).unref?.();
  }

  getLocalState(): unknown {
    return this.#states.get(this.clientID) ?? null;
  }

  setLocalState(state: unknown): void {
    const prev = this.#states.get(this.clientID);
    const clock = (this.#meta.get(this.clientID)?.clock ?? 0) + 1;
    this.#meta.set(this.clientID, { clock, lastUpdated: Date.now() });
    if (state === null) this.#states.delete(this.clientID);
    else this.#states.set(this.clientID, state);
    const had = prev !== undefined;
    const changes: AwarenessChanges = {
      added: !had && state !== null ? [this.clientID] : [],
      updated: had && state !== null ? [this.clientID] : [],
      removed: had && state === null ? [this.clientID] : [],
    };
    const changed = !sameJson(prev ?? null, state);
    if (changed) this.#emit("change", changes, "local");
    // Always announce our own update, even if unchanged: it renews our state.
    if (had || state !== null) this.#emit("update", changes, "local");
  }

  setLocalStateField(field: string, value: unknown): void {
    const state = this.getLocalState();
    if (state !== null && typeof state === "object") {
      this.setLocalState({ ...(state as object), [field]: value });
    }
  }

  getStates(): Map<number, unknown> {
    return this.#states;
  }

  on(event: "change" | "update", listener: Listener): void {
    this.#listeners[event].add(listener);
  }

  off(event: "change" | "update", listener: Listener): void {
    this.#listeners[event].delete(listener);
  }

  destroy(): void {
    clearInterval(this.#timer);
    this.setLocalState(null);
    this.#listeners.change.clear();
    this.#listeners.update.clear();
  }

  #emit(event: "change" | "update", changes: AwarenessChanges, origin: unknown): void {
    for (const listener of this.#listeners[event]) listener(changes, origin);
  }

  #check(): void {
    const now = Date.now();
    const own = this.#meta.get(this.clientID);
    if (this.getLocalState() !== null && own && now - own.lastUpdated >= RENEW_MS) {
      this.setLocalState(this.getLocalState()); // renew
    }
    const removed: number[] = [];
    for (const [client, meta] of this.#meta) {
      if (client === this.clientID) continue;
      if (now - meta.lastUpdated >= TIMEOUT_MS && this.#states.has(client)) {
        this.#states.delete(client);
        removed.push(client);
      }
    }
    if (removed.length > 0) {
      const changes = { added: [], updated: [], removed };
      this.#emit("change", changes, "timeout");
      this.#emit("update", changes, "timeout");
    }
  }

  /** @internal Applies entries from another client (see applyAwarenessUpdate). */
  applyEntries(entries: AwarenessEntry[], origin: unknown): void {
    const now = Date.now();
    const changes: AwarenessChanges = { added: [], updated: [], removed: [] };
    const filtered: AwarenessChanges = { added: [], updated: [], removed: [] };
    for (const { client, clock, state } of entries) {
      if (client === this.clientID) continue; // nobody else speaks for us
      const known = this.#meta.get(client);
      const prev = this.#states.get(client);
      const newer =
        !known ||
        known.clock < clock ||
        (known.clock === clock && state === null && prev !== undefined);
      if (!newer) continue;
      this.#meta.set(client, { clock, lastUpdated: now });
      if (state === null) {
        if (prev === undefined) continue;
        this.#states.delete(client);
        changes.removed.push(client);
        filtered.removed.push(client);
      } else {
        this.#states.set(client, state);
        if (prev === undefined) {
          changes.added.push(client);
          filtered.added.push(client);
        } else {
          changes.updated.push(client);
          if (!sameJson(prev, state)) filtered.updated.push(client);
        }
      }
    }
    if (filtered.added.length + filtered.updated.length + filtered.removed.length > 0) {
      this.#emit("change", filtered, origin);
    }
    if (changes.added.length + changes.updated.length + changes.removed.length > 0) {
      this.#emit("update", changes, origin);
    }
  }

  /** @internal */
  entriesFor(clients: number[]): AwarenessEntry[] {
    return clients.map((client) => ({
      client,
      clock: this.#meta.get(client)?.clock ?? 0,
      state: this.#states.get(client) ?? null,
    }));
  }
}

interface AwarenessEntry {
  client: number;
  clock: number;
  state: unknown;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Available in browsers and in Node; declared here because this package
// compiles without the DOM or Node type libraries.
declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(id: unknown): void;
declare const TextEncoder: { new (): { encode(text: string): Uint8Array } };
declare const TextDecoder: { new (): { decode(bytes: Uint8Array): string } };

/** The current states of `clients`, for sending to others. */
export function encodeAwarenessUpdate(awareness: Awareness, clients: number[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(awareness.entriesFor(clients)));
}

/** Applies states received from others; malformed input is ignored. */
export function applyAwarenessUpdate(
  awareness: Awareness,
  update: Uint8Array,
  origin: unknown,
): void {
  let entries: unknown;
  try {
    entries = JSON.parse(new TextDecoder().decode(update));
  } catch {
    return;
  }
  if (!Array.isArray(entries)) return;
  const valid = entries.filter(
    (e): e is AwarenessEntry =>
      typeof e === "object" &&
      e !== null &&
      Number.isSafeInteger((e as AwarenessEntry).client) &&
      Number.isSafeInteger((e as AwarenessEntry).clock) &&
      // A state (null means "gone") must be given, not just missing.
      Object.hasOwn(e, "state") &&
      (e as AwarenessEntry).state !== undefined,
  );
  awareness.applyEntries(valid, origin);
}
