import { describe, expect, it } from "vitest";
import {
  CARD_TEXT_FIELDS,
  MAX_CARD_DOC_BYTES,
  applyUpdate,
  diffSince,
  editText,
  encodeState,
  encodeStateVector,
  loadCardDoc,
  mergeUpdates,
  newCardDoc,
  onDocUpdate,
  readText,
  seedUpdate,
  type CardDoc,
  type CardTextField,
} from "./crdt.ts";

/** A small seeded PRNG, so a failing case can be replayed from its seed. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "abcdefghij ✓😀";

function randomEdit(doc: CardDoc, random: () => number) {
  const field: CardTextField = random() < 0.7 ? "description" : "title";
  const text = readText(doc, field);
  const index = Math.floor(random() * (text.length + 1));
  const deleteCount =
    random() < 0.3 ? Math.floor(random() * Math.min(4, text.length - index + 1)) : 0;
  let insert = "";
  const n = random() < 0.2 ? 0 : 1 + Math.floor(random() * 4);
  for (let i = 0; i < n; i++) insert += [...ALPHABET][Math.floor(random() * [...ALPHABET].length)];
  // Keep emoji whole, as the editor does.
  const safeIndex = /[\udc00-\udfff]/.test(text[index] ?? "") ? index - 1 : index;
  let safeDelete = deleteCount;
  if (/[\udc00-\udfff]/.test(text[safeIndex + safeDelete] ?? "")) safeDelete++;
  editText(doc, field, safeIndex, Math.min(safeDelete, text.length - safeIndex), insert);
}

describe("card text CRDT under random concurrent editing", () => {
  it("converges on every replica, whatever order updates arrive in", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = rng(seed);
      const origin = newCardDoc();
      applyUpdate(origin, seedUpdate("Plan", "notes"));
      // Client ids come from the seed too, so a failing seed replays exactly.
      const replicas = [1, 2, 3].map((n) => loadCardDoc(encodeState(origin), seed * 10 + n));
      const inboxes: Uint8Array[][] = replicas.map(() => []);
      replicas.forEach((doc, i) =>
        onDocUpdate(doc, (update, from) => {
          if (from === "net") return;
          inboxes.forEach((inbox, j) => {
            if (j !== i) inbox.push(update);
          });
        }),
      );

      for (let step = 0; step < 120; step++) {
        const who = Math.floor(random() * replicas.length);
        if (random() < 0.6) {
          randomEdit(replicas[who]!, random);
        } else if (inboxes[who]!.length > 0) {
          // Deliver some pending updates in a shuffled order, sometimes twice.
          const inbox = inboxes[who]!;
          const k = Math.floor(random() * inbox.length);
          const [update] = inbox.splice(k, 1);
          applyUpdate(replicas[who]!, update!, "net");
          if (random() < 0.1) applyUpdate(replicas[who]!, update!, "net");
        }
      }
      // Deliver everything that's left, in reverse order for good measure.
      replicas.forEach((doc, i) => {
        for (const update of inboxes[i]!.reverse()) applyUpdate(doc, update, "net");
      });

      for (const field of CARD_TEXT_FIELDS) {
        const texts = replicas.map((doc) => readText(doc, field));
        expect(new Set(texts).size, `seed ${seed}, ${field}: ${JSON.stringify(texts)}`).toBe(1);
      }
      // And a replica rebuilt from saved state agrees too.
      const rebuilt = loadCardDoc(encodeState(replicas[0]!));
      expect(readText(rebuilt, "description")).toBe(readText(replicas[1]!, "description"));
    }
  });

  it("converges through state-vector syncs as well as live updates", () => {
    for (let seed = 100; seed < 130; seed++) {
      const random = rng(seed);
      const a = newCardDoc(seed * 10 + 1);
      applyUpdate(a, seedUpdate("x", ""));
      const b = loadCardDoc(encodeState(a), seed * 10 + 2);
      for (let i = 0; i < 40; i++) randomEdit(random() < 0.5 ? a : b, random);
      applyUpdate(b, diffSince(a, encodeStateVector(b)));
      applyUpdate(a, diffSince(b, encodeStateVector(a)));
      expect(readText(a, "description")).toBe(readText(b, "description"));
      expect(readText(a, "title")).toBe(readText(b, "title"));
    }
  });

  it("matches a plain string exactly when one person edits", () => {
    const random = rng(7);
    const doc = newCardDoc();
    let model = "";
    for (let i = 0; i < 500; i++) {
      const index = Math.floor(random() * (model.length + 1));
      const deleteCount = Math.floor(random() * Math.min(3, model.length - index + 1));
      const insert = random() < 0.8 ? "abc".slice(0, 1 + Math.floor(random() * 3)) : "";
      editText(doc, "description", index, deleteCount, insert);
      model = model.slice(0, index) + insert + model.slice(index + deleteCount);
      expect(readText(doc, "description")).toBe(model);
    }
  });

  it("keeps two people's words whole when they type at the same spot", () => {
    const a = newCardDoc();
    applyUpdate(a, seedUpdate("", "start "));
    const b = loadCardDoc(encodeState(a));
    // Each types a word character by character at the end, before syncing.
    for (const ch of "alpha") editText(a, "description", readText(a, "description").length, 0, ch);
    for (const ch of "beta") editText(b, "description", readText(b, "description").length, 0, ch);
    applyUpdate(a, diffSince(b, encodeStateVector(a)));
    applyUpdate(b, diffSince(a, encodeStateVector(b)));
    const text = readText(a, "description");
    expect(text).toBe(readText(b, "description"));
    expect(["start alphabeta", "start betaalpha"]).toContain(text);
  });

  it("stores a heavily edited 5000-character description well under the size limit", () => {
    const doc = newCardDoc();
    const random = rng(42);
    const started = Date.now();
    for (let i = 0; i < 5000; i++) {
      editText(doc, "description", readText(doc, "description").length, 0, "x");
    }
    // Then lots of edits in the middle: deletions leave tombstones behind.
    for (let i = 0; i < 2000; i++) {
      const at = Math.floor(random() * readText(doc, "description").length);
      editText(doc, "description", at, 1, "y");
    }
    const bytes = encodeState(doc).length;
    expect(bytes).toBeLessThan(MAX_CARD_DOC_BYTES / 4);
    expect(readText(loadCardDoc(encodeState(doc)), "description")).toBe(
      readText(doc, "description"),
    );
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("merges updates into one equivalent update", () => {
    const random = rng(9);
    const doc = newCardDoc();
    const updates: Uint8Array[] = [];
    onDocUpdate(doc, (u) => updates.push(u));
    for (let i = 0; i < 50; i++) randomEdit(doc, random);
    const merged = mergeUpdates(updates);
    const target = newCardDoc();
    applyUpdate(target, merged);
    expect(readText(target, "description")).toBe(readText(doc, "description"));
    expect(merged).toEqual(mergeUpdates([...updates].reverse())); // canonical
  });

  it("rejects an update with a bad item without applying any of it", () => {
    // Hand-built: client 5 types "a" in the title, then "b" in field 9.
    // prettier-ignore
    const bad = Uint8Array.from([
      1, 1, 5, 2,                         // version, client table [5], two runs
      0, 0, 1, 0, 0, 1, 0x61, 0,          // client 0, clock 0, lamport 1, field 0, no origin, "a"
      0, 1, 2, 9, 1, 0, 0, 1, 0x62, 0,    // clock 1, lamport 2, field 9, origin (5, 0), "b"
      0,                                  // no deletions
    ]);
    const doc = newCardDoc();
    expect(() => applyUpdate(doc, bad)).toThrow(/unknown field/);
    // Nothing was staged: the valid "a" alone still counts as new.
    const justA = Uint8Array.from([1, 1, 5, 1, 0, 0, 1, 0, 0, 1, 0x61, 0, 0]);
    expect(applyUpdate(doc, justA)).toBe(true);
    expect(readText(doc, "title")).toBe("a");
  });

  it("rejects counters too large to stay exact", () => {
    const doc = newCardDoc();
    // version 1, one client (id 7), one run: client 0, clock 2^50 (LEB128), ...
    const huge = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]; // 2^49
    const update = Uint8Array.from([1, 1, 7, 1, 0, ...huge, 1, 0, 0, 1, 0x61, 0, 0]);
    expect(() => applyUpdate(doc, update)).toThrow(/out-of-range|malformed/);
    expect(readText(doc, "title")).toBe("");
  });

  it("seeds and types text containing NUL the same way", () => {
    const seeded = newCardDoc();
    applyUpdate(seeded, seedUpdate("a\u0000b", ""));
    const typed = newCardDoc();
    editText(typed, "title", 0, 0, "a\u0000b");
    expect(readText(seeded, "title")).toBe("ab");
    expect(readText(typed, "title")).toBe("ab");
    expect(readText(loadCardDoc(encodeState(seeded)), "title")).toBe("ab");
  });

  it("rejects malformed updates instead of corrupting the document", () => {
    const doc = newCardDoc();
    applyUpdate(doc, seedUpdate("ok", ""));
    for (const bad of [
      new Uint8Array([]),
      new Uint8Array([99]),
      new Uint8Array([1, 5]),
      Uint8Array.from([...seedUpdate("x", ""), 7]),
    ]) {
      expect(() => applyUpdate(doc, bad)).toThrow();
    }
    expect(readText(doc, "title")).toBe("ok");
  });
});
