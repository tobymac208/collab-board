import { describe, expect, it, vi } from "vitest";
import {
  applyUpdate,
  createUndo,
  cursorAt,
  cursorIndex,
  isEmptyUpdate,
  isUndoOrigin,
  diffSince,
  editText,
  encodeState,
  encodeStateVector,
  fromBase64,
  loadCardDoc,
  mergeUpdates,
  newCardDoc,
  onDocUpdate,
  readText,
  seedUpdate,
  toBase64,
  type CardDoc,
} from "./crdt.ts";

const seeded = (title: string, description = "") => {
  const doc = newCardDoc();
  applyUpdate(doc, seedUpdate(title, description));
  return doc;
};

/** Exchanges whatever each side is missing, the way a reconnect does. */
function sync(a: CardDoc, b: CardDoc) {
  const toB = diffSince(a, encodeStateVector(b));
  const toA = diffSince(b, encodeStateVector(a));
  applyUpdate(b, toB);
  applyUpdate(a, toA);
}

describe("card text CRDT", () => {
  it("seeds deterministically, so two seeds of the same text don't duplicate it", () => {
    expect(seedUpdate("Plan", "notes")).toEqual(seedUpdate("Plan", "notes"));
    const doc = seeded("Plan", "notes");
    applyUpdate(doc, seedUpdate("Plan", "notes")); // e.g. server seed + offline browser seed
    expect(readText(doc, "title")).toBe("Plan");
    expect(readText(doc, "description")).toBe("notes");
  });

  it("merges concurrent edits to the same text, keeping both", () => {
    const alice = seeded("Plan");
    const bob = loadCardDoc(encodeState(alice));
    editText(alice, "title", 4, 0, " A");
    editText(bob, "title", 0, 0, "B ");
    sync(alice, bob);
    expect(readText(alice, "title")).toBe(readText(bob, "title"));
    expect(readText(alice, "title")).toBe("B Plan A");
  });

  it("converges whatever order updates arrive in, and ignores repeats", () => {
    const origin = seeded("abc");
    const peers = [0, 1, 2].map(() => loadCardDoc(encodeState(origin)));
    const updates: Uint8Array[] = [];
    peers.forEach((doc, i) => {
      onDocUpdate(doc, (u) => updates.push(u));
      editText(doc, "description", 0, 0, `peer${i} `);
    });
    editText(peers[0]!, "title", 1, 1, ""); // a deletion too
    const forward = loadCardDoc(encodeState(origin));
    const backward = loadCardDoc(encodeState(origin));
    for (const u of updates) applyUpdate(forward, u);
    for (const u of [...updates].reverse()) applyUpdate(backward, u);
    expect(applyUpdate(forward, updates[0]!)).toBe(false); // already had it
    expect(readText(forward, "description")).toBe(readText(backward, "description"));
    expect(readText(forward, "title")).toBe("ac");
  });

  it("reports whether an update changed anything", () => {
    const doc = seeded("x");
    const other = loadCardDoc(encodeState(doc));
    let update: Uint8Array | undefined;
    onDocUpdate(other, (u) => (update = u));
    editText(other, "title", 1, 0, "y");
    expect(applyUpdate(doc, update!)).toBe(true);
    expect(applyUpdate(doc, update!)).toBe(false);
  });

  it("merges a batch of updates into one", () => {
    const doc = seeded("");
    const batch: Uint8Array[] = [];
    onDocUpdate(doc, (u) => batch.push(u));
    for (const ch of "hello") editText(doc, "title", readText(doc, "title").length, 0, ch);
    const target = seeded("");
    applyUpdate(target, mergeUpdates(batch));
    expect(readText(target, "title")).toBe("hello");
  });

  it("round-trips bytes through base64", () => {
    const bytes = encodeState(seeded("Ünïcödé ✓", "x".repeat(70_000)));
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });

  it("keeps a cursor next to the same character as others edit before it", () => {
    const doc = seeded("hello world");
    const cursor = cursorAt(doc, "title", 6); // before "world"
    const other = loadCardDoc(encodeState(doc));
    editText(other, "title", 0, 0, ">> ");
    applyUpdate(doc, diffSince(other, encodeStateVector(doc)));
    expect(cursorIndex(doc, "title", cursor)).toBe(9);
    expect(cursorIndex(doc, "description", cursor)).toBeNull(); // another field
    expect(cursorIndex(doc, "title", { nonsense: true })).toBeNull();
  });

  it("undoes only this user's own changes", () => {
    const doc = seeded("base");
    const mine = Symbol("me");
    const undo = createUndo(doc, "title", mine);
    editText(doc, "title", 4, 0, " mine", mine);
    editText(doc, "title", 0, 0, "theirs ", "remote");
    undo.undo();
    expect(readText(doc, "title")).toBe("theirs base");
    undo.redo();
    expect(readText(doc, "title")).toBe("theirs base mine");
    undo.destroy();
  });

  it("undoes a deletion by typing the text back where it was", () => {
    vi.useFakeTimers();
    try {
      const doc = seeded("The quick brown fox");
      const mine = Symbol("me");
      const undo = createUndo(doc, "title", mine);
      editText(doc, "title", 4, 6, "", mine); // delete "quick "
      expect(readText(doc, "title")).toBe("The brown fox");
      // Someone else edits on both sides meanwhile.
      editText(doc, "title", 0, 0, ">> ", "remote");
      editText(doc, "title", readText(doc, "title").length, 0, "!", "remote");
      undo.undo();
      expect(readText(doc, "title")).toBe(">> The quick brown fox!");
      undo.redo();
      expect(readText(doc, "title")).toBe(">> The brown fox!");
      undo.undo();
      expect(readText(doc, "title")).toBe(">> The quick brown fox!");
      // And a peer sees the same result.
      const peer = newCardDoc();
      applyUpdate(peer, encodeState(doc));
      expect(readText(peer, "title")).toBe(">> The quick brown fox!");
      undo.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("undoes a replacement (selection typed over) in one step", () => {
    const doc = seeded("pick red");
    const mine = Symbol("me");
    const undo = createUndo(doc, "title", mine);
    editText(doc, "title", 5, 3, "blue", mine);
    expect(readText(doc, "title")).toBe("pick blue");
    undo.undo();
    expect(readText(doc, "title")).toBe("pick red");
    undo.redo();
    expect(readText(doc, "title")).toBe("pick blue");
    undo.destroy();
  });

  it("undoes separate bursts of typing one at a time", () => {
    vi.useFakeTimers();
    try {
      const doc = seeded("");
      const mine = Symbol("me");
      const undo = createUndo(doc, "title", mine);
      editText(doc, "title", 0, 0, "one", mine);
      vi.advanceTimersByTime(1000);
      editText(doc, "title", 3, 0, " two", mine);
      undo.undo();
      expect(readText(doc, "title")).toBe("one");
      undo.undo();
      expect(readText(doc, "title")).toBe("");
      undo.redo();
      undo.redo();
      expect(readText(doc, "title")).toBe("one two");
      undo.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels out text typed and deleted within one burst", () => {
    const doc = seeded("");
    const mine = Symbol("me");
    const undo = createUndo(doc, "title", mine);
    editText(doc, "title", 0, 0, "abc", mine);
    editText(doc, "title", 2, 1, "", mine); // backspace the "c" straight away
    undo.undo();
    expect(readText(doc, "title")).toBe(""); // not "c"
    undo.redo();
    expect(readText(doc, "title")).toBe("ab");
    undo.destroy();
  });

  it("keeps undoing older steps after an undo retyped their text", () => {
    vi.useFakeTimers();
    try {
      const doc = seeded("");
      const mine = Symbol("me");
      const undo = createUndo(doc, "title", mine);
      editText(doc, "title", 0, 0, "abc", mine);
      vi.advanceTimersByTime(1000);
      editText(doc, "title", 2, 1, "", mine); // a separate step: delete "c"
      undo.undo(); // types "c" back, as a new character
      expect(readText(doc, "title")).toBe("abc");
      undo.undo(); // removes the whole "abc", including the retyped "c"
      expect(readText(doc, "title")).toBe("");
      undo.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recognises an empty diff", () => {
    const a = seeded("same");
    const b = loadCardDoc(encodeState(a));
    expect(isEmptyUpdate(diffSince(a, encodeStateVector(b)))).toBe(true);
    editText(a, "title", 0, 0, "x");
    expect(isEmptyUpdate(diffSince(a, encodeStateVector(b)))).toBe(false);
  });

  it("counts an update that arrives before its dependency as a change", () => {
    const origin = seeded("");
    const writer = loadCardDoc(encodeState(origin));
    const updates: Uint8Array[] = [];
    onDocUpdate(writer, (u) => updates.push(u));
    editText(writer, "title", 0, 0, "a");
    editText(writer, "title", 1, 0, "b"); // depends on "a"
    const receiver = loadCardDoc(encodeState(origin));
    expect(applyUpdate(receiver, updates[1]!)).toBe(true); // held as pending, still new
    expect(readText(receiver, "title")).toBe(""); // not visible yet
    expect(applyUpdate(receiver, updates[1]!)).toBe(false); // already holding it
    expect(applyUpdate(receiver, updates[0]!)).toBe(true);
    expect(readText(receiver, "title")).toBe("ab"); // gap filled
    // And the pending part survives being saved and reloaded.
    const partial = loadCardDoc(encodeState(origin));
    applyUpdate(partial, updates[1]!);
    const reloaded = loadCardDoc(encodeState(partial));
    applyUpdate(reloaded, updates[0]!);
    expect(readText(reloaded, "title")).toBe("ab");
  });

  it("labels undo and redo changes so they can be sent as local edits", () => {
    const doc = seeded("base");
    const mine = Symbol("me");
    const undo = createUndo(doc, "title", mine);
    editText(doc, "title", 4, 0, "!", mine);
    const origins: unknown[] = [];
    onDocUpdate(doc, (_u, origin) => origins.push(origin));
    undo.undo();
    undo.redo();
    expect(origins).toHaveLength(2);
    expect(origins.every(isUndoOrigin)).toBe(true);
    expect(isUndoOrigin(mine)).toBe(false);
    expect(isUndoOrigin(null)).toBe(false);
  });

  it("keeps a cursor with its own text when someone types at the same spot", () => {
    const doc = seeded("Plan");
    const mine = cursorAt(doc, "title", 4); // typing at the end
    const other = loadCardDoc(encodeState(doc));
    editText(other, "title", 4, 0, " theirs");
    applyUpdate(doc, diffSince(other, encodeStateVector(doc)));
    expect(readText(doc, "title")).toBe("Plan theirs");
    expect(cursorIndex(doc, "title", mine)).toBe(4); // still right after "Plan"
  });
});
