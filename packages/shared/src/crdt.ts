/**
 * Card text as a CRDT (phase 5b: hand-rolled, replacing Yjs).
 *
 * Each card has one document holding two text fields. Edits from anyone, in
 * any order, merge character by character, and applying the same update
 * twice is harmless, so there's nothing to conflict and nothing to dedupe.
 *
 * ## The algorithm: RGA
 *
 * Every character ever typed is an item with a unique id (the typing
 * client's id plus a per-client counter, the "clock") and remembers its
 * *origin*: the character it was typed directly after. A field is the
 * sequence of its items in document order; deleted items stay in the
 * sequence as tombstones (their text blanked when stored), so later edits
 * can still refer to them.
 *
 * To place an item, start right after its origin and skip every item with
 * a greater Lamport timestamp. Lamport timestamps grow along every causal
 * chain (each new item gets one more than anything its author had seen), so
 * this puts concurrent inserts at the same spot in a consistent order on
 * every replica (newest first, client id breaking ties) and keeps each
 * person's run of typing together, because each character's origin is the
 * one they typed before it.
 *
 * ## Sync
 *
 * A state vector says, per client, how many of its items a replica has.
 * `diffSince` sends everything beyond a peer's vector plus all deletions.
 * Items are integrated in per-client order once their origin is present; an
 * item that arrives early waits as "pending" (and is kept when saving), so
 * updates can arrive in any order.
 *
 * Updates and state vectors are compact binary (base64 on the wire): runs of
 * consecutive typing by one client are stored as one string.
 */

export const CARD_TEXT_FIELDS = ["title", "description"] as const;
export type CardTextField = (typeof CARD_TEXT_FIELDS)[number];

/** Upper bound for a stored card document, tombstones included. */
export const MAX_CARD_DOC_BYTES = 256 * 1024;

const FORMAT_VERSION = 1;
/** The seed's client id. Real documents never use it (see `randomClientId`). */
const SEED_CLIENT_ID = 0;

interface Id {
  client: number;
  clock: number;
}

interface Item extends Id {
  lamport: number;
  field: number;
  origin: Id | null;
  /** One UTF-16 code unit; "" for a tombstone loaded from storage (its text isn't kept). */
  char: string;
  deleted: boolean;
}

const keyOf = (id: Id) => `${id.client}:${id.clock}`;
const fieldIndex = (field: CardTextField) => CARD_TEXT_FIELDS.indexOf(field);

/** Details of one change, for undo. */
interface Change {
  origin: unknown;
  inserted: Item[];
  deleted: Item[];
}

type UpdateListener = (update: Uint8Array, origin: unknown) => void;

function randomClientId(): number {
  // 1..2^32-1, so it never collides with the seed's 0.
  return (Math.floor(Math.random() * 0xfffffffe) + 1) >>> 0;
}

export class CardDoc {
  /**
   * This replica's client id; new for every document object. Tests may fix
   * it (to replay a fuzz case exactly); it must never be the seed's 0.
   */
  readonly clientID: number;

  constructor(clientID: number = randomClientId()) {
    if (!Number.isSafeInteger(clientID) || clientID <= SEED_CLIENT_ID) {
      throw new Error("a document's client id must be a positive integer");
    }
    this.clientID = clientID;
  }

  #items = new Map<string, Item>();
  /** Items in document order, per field, tombstones included. */
  #seq: Item[][] = CARD_TEXT_FIELDS.map(() => []);
  /** Items integrated per client (the state vector). */
  #sv = new Map<number, number>();
  #lamport = 0;
  /** Items waiting for an earlier item of their client or for their origin. */
  #pending = new Map<string, Item>();
  /** Deletions of items we don't have yet. */
  #pendingDeletes = new Set<string>();
  #listeners = new Set<UpdateListener>();
  #changeListeners = new Set<(change: Change) => void>();
  #text: (string | null)[] = CARD_TEXT_FIELDS.map(() => null);
  /** Where the last item was integrated, to place runs without searching. */
  #last: { key: string; field: number; index: number } | null = null;

  // ---- reading ---------------------------------------------------------

  read(field: CardTextField): string {
    const f = fieldIndex(field);
    this.#text[f] ??= this.#seq
      [f]!.filter((i) => !i.deleted)
      .map((i) => i.char)
      .join("");
    return this.#text[f]!;
  }

  /** The visible item at `index` (0-based), or undefined. */
  #visibleAt(f: number, index: number): Item | undefined {
    let n = 0;
    for (const item of this.#seq[f]!) {
      if (item.deleted) continue;
      if (n === index) return item;
      n++;
    }
    return undefined;
  }

  /** How many visible items come before `item` in its field. */
  #visibleBefore(item: Item): number {
    let n = 0;
    for (const other of this.#seq[item.field]!) {
      if (other === item) return n;
      if (!other.deleted) n++;
    }
    return n;
  }

  // ---- integrating -----------------------------------------------------

  #position(item: Item): number {
    const seq = this.#seq[item.field]!;
    let index = 0;
    if (item.origin) {
      const originKey = keyOf(item.origin);
      if (this.#last && this.#last.key === originKey && this.#last.field === item.field) {
        index = this.#last.index + 1;
      } else {
        const origin = this.#items.get(originKey)!;
        index = seq.indexOf(origin) + 1;
      }
    }
    // Skip items with a greater timestamp: newer concurrent inserts at this
    // spot, and everything typed after them.
    while (index < seq.length) {
      const other = seq[index]!;
      if (
        other.lamport > item.lamport ||
        (other.lamport === item.lamport && other.client > item.client)
      ) {
        index++;
      } else {
        break;
      }
    }
    return index;
  }

  #integrate(item: Item): void {
    const key = keyOf(item);
    const index = this.#position(item);
    this.#seq[item.field]!.splice(index, 0, item);
    this.#items.set(key, item);
    this.#sv.set(item.client, item.clock + 1);
    this.#lamport = Math.max(this.#lamport, item.lamport);
    this.#text[item.field] = null;
    this.#last = { key, field: item.field, index };
    if (this.#pendingDeletes.delete(key)) item.deleted = true;
  }

  #ready(item: Item): boolean {
    return (
      (this.#sv.get(item.client) ?? 0) === item.clock &&
      (item.origin === null || this.#items.has(keyOf(item.origin)))
    );
  }

  /** Integrates every pending item that has become ready, in client order. */
  #drainPending(): Item[] {
    const integrated: Item[] = [];
    if (this.#pending.size === 0) return integrated;
    const byClient = new Map<number, Item[]>();
    for (const item of this.#pending.values()) {
      const queue = byClient.get(item.client) ?? [];
      queue.push(item);
      byClient.set(item.client, queue);
    }
    for (const queue of byClient.values()) queue.sort((a, b) => a.clock - b.clock);
    // Walk each client's queue with an index (shift() would make a large
    // update quadratic), integrating heads as they become ready.
    const next = new Map<number, number>();
    let progress = true;
    while (progress) {
      progress = false;
      for (const [client, queue] of byClient) {
        let i = next.get(client) ?? 0;
        while (i < queue.length && this.#ready(queue[i]!)) {
          const item = queue[i]!;
          this.#pending.delete(keyOf(item));
          this.#integrate(item);
          integrated.push(item);
          i++;
          progress = true;
        }
        next.set(client, i);
      }
    }
    return integrated;
  }

  // ---- local edits -----------------------------------------------------

  /** Replaces `deleteCount` characters at `index` with `insert`, as one change. */
  edit(field: CardTextField, index: number, deleteCount: number, insert: string, origin?: unknown) {
    const f = fieldIndex(field);
    insert = storable(insert);
    const deleted: Item[] = [];
    for (let i = 0; i < deleteCount; i++) {
      const item = this.#visibleAt(f, index); // the next one slides into place
      if (!item) break;
      item.deleted = true;
      this.#text[f] = null;
      deleted.push(item);
    }
    const inserted: Item[] = [];
    let left = index > 0 ? (this.#visibleAt(f, index - 1) ?? null) : null;
    for (const char of insert) {
      for (let u = 0; u < char.length; u++) {
        const item: Item = {
          client: this.clientID,
          clock: this.#sv.get(this.clientID) ?? 0,
          lamport: this.#lamport + 1,
          field: f,
          origin: left ? { client: left.client, clock: left.clock } : null,
          char: char[u]!,
          deleted: false,
        };
        this.#integrate(item);
        inserted.push(item);
        left = item;
      }
    }
    if (inserted.length === 0 && deleted.length === 0) return;
    this.#emit(encodeItems(inserted, deleted), { origin, inserted, deleted });
  }

  /**
   * Deletes specific items (undo uses this: what to remove is known by
   * identity, not position). Returns the ones that weren't deleted already,
   * and announces them as one change.
   */
  deleteItems(items: Item[], origin: unknown): Item[] {
    const done: Item[] = [];
    for (const item of items) {
      const live = this.#items.get(keyOf(item));
      if (!live || live.deleted) continue;
      live.deleted = true;
      this.#text[live.field] = null;
      done.push(live);
    }
    if (done.length > 0) this.#emit(encodeItems([], done), { origin, inserted: [], deleted: done });
    return done;
  }

  #emit(update: Uint8Array, change: Change): void {
    for (const listener of this.#changeListeners) listener(change);
    for (const listener of this.#listeners) listener(update, change.origin);
  }

  // ---- remote updates --------------------------------------------------

  apply(update: Uint8Array, origin: unknown): boolean {
    const decoded = decodeUpdate(update);
    // Check the whole update before staging any of it, so a bad one leaves
    // the document untouched.
    for (const item of decoded.items) {
      if (item.field < 0 || item.field >= CARD_TEXT_FIELDS.length) {
        throw new Error("card text update refers to an unknown field");
      }
    }
    let changed = false;
    for (const item of decoded.items) {
      const key = keyOf(item);
      if (this.#items.has(key) || this.#pending.has(key)) continue;
      this.#pending.set(key, item);
      changed = true;
    }
    const integrated = this.#drainPending();
    const deleted: Item[] = [];
    for (const key of decoded.deletes) {
      const item = this.#items.get(key);
      if (item) {
        if (!item.deleted) {
          item.deleted = true;
          this.#text[item.field] = null;
          deleted.push(item);
          changed = true;
        }
      } else if (!this.#pendingDeletes.has(key)) {
        this.#pendingDeletes.add(key);
        changed = true;
      }
    }
    if (changed) this.#emit(update, { origin, inserted: integrated, deleted });
    return changed;
  }

  // ---- encoding --------------------------------------------------------

  stateVector(): Uint8Array {
    const w = new Writer();
    w.byte(FORMAT_VERSION);
    const clients = [...this.#sv.entries()].sort((a, b) => a[0] - b[0]);
    w.uint(clients.length);
    for (const [client, clock] of clients) {
      w.uint(client);
      w.uint(clock);
    }
    return w.done();
  }

  /** Everything beyond `stateVector` (all of it, if omitted), plus every deletion. */
  encode(stateVector?: Uint8Array): Uint8Array {
    const known = stateVector ? decodeStateVector(stateVector) : new Map<number, number>();
    const items = [...this.#items.values(), ...this.#pending.values()].filter(
      (item) => item.clock >= (known.get(item.client) ?? 0),
    );
    const deletes = new Set(this.#pendingDeletes);
    for (const [key, item] of this.#items) if (item.deleted) deletes.add(key);
    return encodeUpdate(items, deletes);
  }

  // ---- cursors -----------------------------------------------------------

  cursorAt(field: CardTextField, index: number): TextCursor {
    if (index <= 0) return { f: field, s: true };
    const item = this.#visibleAt(fieldIndex(field), index - 1);
    if (!item) return { f: field, e: true }; // past the end: stick to the end
    return { f: field, c: item.client, k: item.clock };
  }

  cursorIndex(field: CardTextField, cursor: TextCursor): number | null {
    if (typeof cursor !== "object" || cursor === null) return null;
    const c = cursor as { f?: unknown; s?: unknown; e?: unknown; c?: unknown; k?: unknown };
    if (c.f !== field) return null;
    if (c.s === true) return 0;
    if (c.e === true) return this.read(field).length;
    if (typeof c.c !== "number" || typeof c.k !== "number") return null;
    const item = this.#items.get(keyOf({ client: c.c, clock: c.k }));
    if (!item || item.field !== fieldIndex(field)) return null;
    return this.#visibleBefore(item) + (item.deleted ? 0 : 1);
  }

  // ---- for undo ----------------------------------------------------------

  /** Where re-inserted text for `item` belongs now: just after its visible predecessor. */
  restoreIndex(item: Id): number {
    // Undo holds copies of deleted items; find the document's own by id.
    // (Deleted items stay as tombstones, so it's always there.)
    const live = this.#items.get(keyOf(item));
    return live ? this.#visibleBefore(live) : 0;
  }

  onChange(listener: (change: Change) => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  // ---- events ------------------------------------------------------------

  onUpdate(listener: UpdateListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  destroy(): void {
    this.#listeners.clear();
    this.#changeListeners.clear();
  }
}

// ---- public functions (the interface the app uses) ---------------------------

export function newCardDoc(clientID?: number): CardDoc {
  return new CardDoc(clientID);
}

/** A document from its encoded state (as stored, or as saved offline). */
export function loadCardDoc(state: Uint8Array, clientID?: number): CardDoc {
  const doc = new CardDoc(clientID);
  doc.apply(state, undefined);
  return doc;
}

/**
 * The first update of a card's document, built from its text at that point.
 *
 * Deterministic: the same title and description always give the same bytes
 * (a fixed client id, fixed operation order and a canonical encoding). So
 * when the server seeds a card from its stored text and a browser seeds the
 * same card offline from the same text, the two seeds are one and the same
 * edit, and merging them doesn't duplicate the title.
 */
export function seedUpdate(title: string, description: string): Uint8Array {
  const items: Item[] = [];
  let clock = 0;
  for (const [field, text] of [storable(title), storable(description)].entries()) {
    let origin: Id | null = null;
    for (let i = 0; i < text.length; i++) {
      const item: Item = {
        client: SEED_CLIENT_ID,
        clock,
        lamport: clock + 1,
        field,
        origin,
        char: text[i]!,
        deleted: false,
      };
      items.push(item);
      origin = { client: SEED_CLIENT_ID, clock };
      clock++;
    }
  }
  return encodeUpdate(items, new Set());
}

export const encodeState = (doc: CardDoc): Uint8Array => doc.encode();

/** A summary of what a document contains, for asking a peer what's missing. */
export const encodeStateVector = (doc: CardDoc): Uint8Array => doc.stateVector();

/** Everything in `doc` that a peer with `stateVector` doesn't have yet. */
export const diffSince = (doc: CardDoc, stateVector: Uint8Array): Uint8Array =>
  doc.encode(stateVector);

/**
 * Merges `update` into `doc`. Returns whether that changed anything: false
 * for an update the document already contained (a resend, or an echo).
 * An update that arrives before one it depends on is held as pending; that
 * still counts as a change, since it must be saved and passed on.
 */
export function applyUpdate(doc: CardDoc, update: Uint8Array, origin?: unknown): boolean {
  return doc.apply(update, origin);
}

/** Combines several updates into one (e.g. a batch of keystrokes). */
export function mergeUpdates(updates: Uint8Array[]): Uint8Array {
  const items = new Map<string, Item>();
  const deletes = new Set<string>();
  for (const update of updates) {
    const decoded = decodeUpdate(update);
    for (const item of decoded.items) if (!items.has(keyOf(item))) items.set(keyOf(item), item);
    for (const key of decoded.deletes) deletes.add(key);
  }
  return encodeUpdate([...items.values()], deletes);
}

export const readText = (doc: CardDoc, field: CardTextField): string => doc.read(field);

/** Replaces `deleteCount` characters at `index` with `insert`, as one change. */
export function editText(
  doc: CardDoc,
  field: CardTextField,
  index: number,
  deleteCount: number,
  insert: string,
  origin?: unknown,
): void {
  doc.edit(field, index, deleteCount, insert, origin);
}

/** Calls `listener` after every change to the document, with its origin. */
export function onDocUpdate(
  doc: CardDoc,
  listener: (update: Uint8Array, origin: unknown) => void,
): () => void {
  return doc.onUpdate(listener);
}

/** True for an update that contains nothing (e.g. a diff when both sides agree). */
export function isEmptyUpdate(update: Uint8Array): boolean {
  try {
    const decoded = decodeUpdate(update);
    return decoded.items.length === 0 && decoded.deletes.size === 0;
  } catch {
    return false;
  }
}

// ---- cursors -----------------------------------------------------------------
//
// A cursor is stored relative to the character before it, not as a number,
// so it stays put when other people insert or delete text elsewhere, and
// when someone types exactly where it is, it stays after its owner's text
// instead of jumping past theirs.

/** A cursor position in a text field, as JSON-friendly data for sending to others. */
export type TextCursor = unknown;

export const cursorAt = (doc: CardDoc, field: CardTextField, index: number): TextCursor =>
  doc.cursorAt(field, index);

/** Where a cursor is now, or null if it doesn't belong to this field. */
export const cursorIndex = (
  doc: CardDoc,
  field: CardTextField,
  cursor: TextCursor,
): number | null => doc.cursorIndex(field, cursor);

// ---- undo --------------------------------------------------------------------

export interface TextUndo {
  undo(): void;
  redo(): void;
  destroy(): void;
}

/** Undo managers made by createUndo; their own changes count as local edits. */
const undoManagers = new WeakSet<object>();

/**
 * Whether a change came from undo/redo. Undo changes are labelled with the
 * undo manager rather than the origin of the typing being undone, so code
 * that sends local edits must check for this too, or undo would only happen
 * in this browser.
 */
export function isUndoOrigin(origin: unknown): boolean {
  return typeof origin === "object" && origin !== null && undoManagers.has(origin);
}

/** Changes closer together than this undo as one step (a burst of typing). */
const UNDO_GROUP_MS = 500;

interface UndoStep {
  /** Items this step added; undoing deletes them. */
  inserted: Item[];
  /** Items this step deleted, with their text; undoing types it back. */
  deleted: Item[];
}

/**
 * Undo/redo for one field, covering only changes made with `origin` (this
 * user's typing), so undo never removes someone else's text.
 *
 * Undoing an insertion deletes the inserted characters. Undoing a deletion
 * types the deleted text back where it was (as new characters, since a
 * CRDT never resurrects deleted ones). Redo does the reverse.
 */
export function createUndo(doc: CardDoc, field: CardTextField, origin: unknown): TextUndo {
  const f = fieldIndex(field);
  const undoStack: UndoStep[] = [];
  const redoStack: UndoStep[] = [];
  let lastAt = 0;
  const manager = { field };
  undoManagers.add(manager);
  /**
   * Undoing a deletion types the text back as new characters with new ids.
   * Older history steps still name the old ids, so map each old id to the
   * character that replaced it, and follow the map when acting on a step.
   */
  const replaced = new Map<string, Item>();
  const current = (item: Item): Item => {
    let at = item;
    for (let next = replaced.get(keyOf(at)); next; next = replaced.get(keyOf(at))) at = next;
    return at;
  };

  const own = (items: Item[]) => items.filter((i) => i.field === f);

  const stop = doc.onChange((change) => {
    if (change.origin !== origin) return;
    const inserted = own(change.inserted);
    const deleted = own(change.deleted).map((i) => ({ ...i }));
    if (inserted.length === 0 && deleted.length === 0) return;
    const now = Date.now();
    const top = undoStack.at(-1);
    if (top && now - lastAt < UNDO_GROUP_MS) {
      top.inserted.push(...inserted);
      // Text typed and deleted again within one burst cancels out: undoing
      // the burst should neither restore it nor try to delete it.
      const typedHere = new Set(top.inserted.map((i) => keyOf(current(i))));
      for (const item of deleted) {
        if (typedHere.has(keyOf(item))) {
          top.inserted = top.inserted.filter((i) => keyOf(current(i)) !== keyOf(item));
        } else {
          top.deleted.push(item);
        }
      }
    } else {
      undoStack.push({ inserted, deleted });
    }
    lastAt = now;
    redoStack.length = 0;
  });

  /** Applies the inverse of `step` and returns the step that would undo that. */
  function invert(step: UndoStep): UndoStep {
    const result: UndoStep = { inserted: [], deleted: [] };
    // Type deleted text back, in runs, each just after its old predecessor.
    const runs: Item[][] = [];
    for (const item of step.deleted) {
      const run = runs.at(-1);
      const prev = run?.at(-1);
      if (run && prev && prev.client === item.client && prev.clock + 1 === item.clock)
        run.push(item);
      else runs.push([item]);
    }
    for (const run of runs.reverse()) {
      const text = run.map((i) => i.char).join("");
      if (!text) continue;
      const index = doc.restoreIndex(run[0]!);
      const restored: Item[] = [];
      const stopCapture = doc.onChange((change) => restored.push(...own(change.inserted)));
      doc.edit(field, index, 0, text, manager);
      stopCapture();
      result.inserted.push(...restored);
      // One new character per old one (text dropped from storage is skipped
      // above, so a run with any missing text isn't restored at all).
      if (restored.length === run.length) {
        run.forEach((old, i) => replaced.set(keyOf(old), restored[i]!));
      }
    }
    // Delete what was inserted (if nobody else already has), following any
    // characters an undo has since replaced.
    const removed = doc.deleteItems(step.inserted.map(current), manager);
    result.deleted.push(...removed.map((i) => ({ ...i, deleted: false })));
    return result;
  }

  return {
    undo() {
      const step = undoStack.pop();
      if (step) redoStack.push(invert(step));
      lastAt = 0;
    },
    redo() {
      const step = redoStack.pop();
      if (step) undoStack.push(invert(step));
      lastAt = 0;
    },
    destroy: stop,
  };
}

// ---- binary encoding ---------------------------------------------------------

class Writer {
  #bytes: number[] = [];
  byte(b: number) {
    this.#bytes.push(b & 0xff);
  }
  /** Unsigned LEB128, for integers up to 2^53. */
  uint(n: number) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`can't encode ${n}`);
    while (n >= 0x80) {
      this.#bytes.push((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.#bytes.push(n);
  }
  units(text: string) {
    for (let i = 0; i < text.length; i++) {
      const u = text.charCodeAt(i);
      this.#bytes.push(u & 0xff, u >> 8);
    }
  }
  done(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
}

class Reader {
  #pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  byte(): number {
    if (this.#pos >= this.bytes.length) throw new Error("card text update is truncated");
    return this.bytes[this.#pos++]!;
  }
  uint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.byte();
      n += (b & 0x7f) * scale;
      if (n > MAX_COUNTER) throw new Error("card text update has an out-of-range number");
      if (b < 0x80) return n;
      scale *= 0x80;
    }
  }
  units(count: number): string {
    if (this.#pos + count * 2 > this.bytes.length) throw new Error("card text update is truncated");
    let text = "";
    for (let i = 0; i < count; i++) {
      text += String.fromCharCode(this.bytes[this.#pos]! | (this.bytes[this.#pos + 1]! << 8));
      this.#pos += 2;
    }
    return text;
  }
  get atEnd() {
    return this.#pos === this.bytes.length;
  }
}

const HAS_ORIGIN = 1;
/** Stands in for a deleted character's text, which is never stored. */
const BLANK = "\u0000";

/**
 * Text as the document can hold it. NUL is the stored stand-in for deleted
 * text, so it can't also be real text; seeds and edits both drop it, so a
 * seed built from text containing NUL matches what typing it would give.
 */
const storable = (text: string) => text.replaceAll(BLANK, "");

/**
 * Largest clock or timestamp accepted from an update. Leaves room for
 * millions of further edits while staying exactly representable (below
 * 2^53), so `clock + 1` never loses precision or becomes unencodable.
 */
const MAX_COUNTER = 2 ** 48;

/**
 * Canonical encoding: a table of the client ids involved, then items sorted
 * by (client, clock) and collapsed into runs of consecutive typing (same
 * client and field, consecutive clocks and timestamps, each item's origin
 * the one before it), then deletions as ranges of clocks per client.
 *
 * Deleted characters keep their place in a run but their text is replaced
 * by a blank, so tombstones cost two bytes each and never split a run, and
 * deleted text isn't kept around.
 */
function encodeUpdate(items: Item[], deletes: Set<string>): Uint8Array {
  const sorted = [...items].sort((a, b) => a.client - b.client || a.clock - b.clock);
  const runs: Item[][] = [];
  for (const item of sorted) {
    const run = runs.at(-1);
    const prev = run?.at(-1);
    if (
      run &&
      prev &&
      prev.client === item.client &&
      prev.clock + 1 === item.clock &&
      prev.lamport + 1 === item.lamport &&
      prev.field === item.field &&
      item.origin?.client === prev.client &&
      item.origin.clock === prev.clock
    ) {
      run.push(item);
    } else {
      runs.push([item]);
    }
  }

  const deleteIds = [...deletes].map((key) => {
    const [client, clock] = key.split(":").map(Number) as [number, number];
    return { client, clock };
  });
  const clients = [
    ...new Set([
      ...sorted.flatMap((i) => (i.origin ? [i.client, i.origin.client] : [i.client])),
      ...deleteIds.map((d) => d.client),
    ]),
  ].sort((a, b) => a - b);
  const clientIndex = new Map(clients.map((c, i) => [c, i]));

  const w = new Writer();
  w.byte(FORMAT_VERSION);
  w.uint(clients.length);
  for (const client of clients) w.uint(client);

  w.uint(runs.length);
  for (const run of runs) {
    const first = run[0]!;
    w.uint(clientIndex.get(first.client)!);
    w.uint(first.clock);
    w.uint(first.lamport);
    w.uint(first.field);
    w.byte(first.origin ? HAS_ORIGIN : 0);
    if (first.origin) {
      w.uint(clientIndex.get(first.origin.client)!);
      w.uint(first.origin.clock);
    }
    w.uint(run.length);
    w.units(
      run.map((i) => (i.deleted || deletes.has(keyOf(i)) || !i.char ? BLANK : i.char)).join(""),
    );
  }

  const byClient = new Map<number, number[]>();
  for (const { client, clock } of deleteIds) {
    const clocks = byClient.get(client) ?? [];
    clocks.push(clock);
    byClient.set(client, clocks);
  }
  const ranges: [number, number, number][] = [];
  for (const [client, clocks] of [...byClient.entries()].sort((a, b) => a[0] - b[0])) {
    clocks.sort((a, b) => a - b);
    let start = clocks[0]!;
    let length = 1;
    for (let i = 1; i <= clocks.length; i++) {
      if (clocks[i] === start + length) {
        length++;
      } else {
        ranges.push([client, start, length]);
        start = clocks[i]!;
        length = 1;
      }
    }
  }
  w.uint(ranges.length);
  for (const [client, clock, length] of ranges) {
    w.uint(clientIndex.get(client)!);
    w.uint(clock);
    w.uint(length);
  }
  return w.done();
}

/** Limits that keep a hostile update from making us allocate absurd amounts. */
const MAX_DECODED_ITEMS = 1_000_000;

function decodeUpdate(update: Uint8Array): { items: Item[]; deletes: Set<string> } {
  const r = new Reader(update);
  if (r.byte() !== FORMAT_VERSION) throw new Error("unsupported card text format");
  const clients: number[] = [];
  const clientCount = r.uint();
  if (clientCount > MAX_DECODED_ITEMS) throw new Error("card text update is malformed");
  for (let i = 0; i < clientCount; i++) clients.push(r.uint());
  const client = (index: number) => {
    const id = clients[index];
    if (id === undefined) throw new Error("card text update refers to an unknown client");
    return id;
  };

  const items: Item[] = [];
  const runCount = r.uint();
  for (let run = 0; run < runCount; run++) {
    const author = client(r.uint());
    const clock = r.uint();
    const lamport = r.uint();
    const field = r.uint();
    const flags = r.byte();
    const origin = flags & HAS_ORIGIN ? { client: client(r.uint()), clock: r.uint() } : null;
    const length = r.uint();
    if (
      length === 0 ||
      items.length + length > MAX_DECODED_ITEMS ||
      clock + length > MAX_COUNTER ||
      lamport + length > MAX_COUNTER
    ) {
      throw new Error("card text update has a malformed run");
    }
    const text = r.units(length);
    for (let i = 0; i < length; i++) {
      const char = text[i]!;
      items.push({
        client: author,
        clock: clock + i,
        lamport: lamport + i,
        field,
        origin: i === 0 ? origin : { client: author, clock: clock + i - 1 },
        char: char === BLANK ? "" : char,
        deleted: false,
      });
    }
  }
  const deletes = new Set<string>();
  const rangeCount = r.uint();
  for (let i = 0; i < rangeCount; i++) {
    const author = client(r.uint());
    const clock = r.uint();
    const length = r.uint();
    if (length === 0 || deletes.size + length > MAX_DECODED_ITEMS || clock + length > MAX_COUNTER) {
      throw new Error("card text update has a malformed deletion");
    }
    for (let k = 0; k < length; k++) deletes.add(keyOf({ client: author, clock: clock + k }));
  }
  if (!r.atEnd) throw new Error("card text update has trailing data");
  return { items, deletes };
}

function decodeStateVector(bytes: Uint8Array): Map<number, number> {
  const r = new Reader(bytes);
  if (r.byte() !== FORMAT_VERSION) throw new Error("unsupported state vector format");
  const sv = new Map<number, number>();
  const count = r.uint();
  for (let i = 0; i < count; i++) sv.set(r.uint(), r.uint());
  if (!r.atEnd) throw new Error("state vector has trailing data");
  return sv;
}

/** A delta of just these inserted and deleted items (what one local change sends). */
function encodeItems(inserted: Item[], deleted: Item[]): Uint8Array {
  return encodeUpdate(inserted, new Set(deleted.map(keyOf)));
}

// ---- wire encoding -----------------------------------------------------------

// Available in browsers and in Node (16+); declared here because this package
// compiles without the DOM type library.
declare function btoa(data: string): string;
declare function atob(data: string): string;

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
