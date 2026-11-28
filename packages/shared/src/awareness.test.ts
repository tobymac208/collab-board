import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "./awareness.ts";

declare const TextEncoder: { new (): { encode(text: string): Uint8Array } };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Two awareness instances wired together, like two browsers through the server. */
function pair() {
  const a = new Awareness({ clientID: 1 });
  const b = new Awareness({ clientID: 2 });
  const link = (from: Awareness, to: Awareness) =>
    from.on("update", ({ added, updated, removed }, origin) => {
      if (origin === "remote") return;
      applyAwarenessUpdate(
        to,
        encodeAwarenessUpdate(from, [...added, ...updated, ...removed]),
        "remote",
      );
    });
  link(a, b);
  link(b, a);
  return { a, b };
}

describe("Awareness", () => {
  it("shares each client's state with the other", () => {
    const { a, b } = pair();
    a.setLocalState({ user: "Ada", cursor: 3 });
    expect(b.getStates().get(1)).toEqual({ user: "Ada", cursor: 3 });
    b.setLocalStateField("user", "Bob");
    expect(a.getStates().get(2)).toEqual({ user: "Bob" });
  });

  it("removes a client that clears its state", () => {
    const { a, b } = pair();
    a.setLocalState({ user: "Ada" });
    const removed: number[] = [];
    b.on("change", ({ removed: r }) => removed.push(...r));
    a.setLocalState(null);
    expect(b.getStates().has(1)).toBe(false);
    expect(removed).toEqual([1]);
  });

  it("ignores an older state that arrives late", () => {
    const a = new Awareness({ clientID: 1 });
    const b = new Awareness({ clientID: 2 });
    a.setLocalState({ v: 1 });
    const old = encodeAwarenessUpdate(a, [1]);
    a.setLocalState({ v: 2 });
    applyAwarenessUpdate(b, encodeAwarenessUpdate(a, [1]), "remote");
    applyAwarenessUpdate(b, old, "remote");
    expect(b.getStates().get(1)).toEqual({ v: 2 });
  });

  it("renews its own state and drops others that go quiet", () => {
    const { a, b } = pair();
    a.setLocalState({ user: "Ada" });
    // A third client that crashes after saying hello.
    const ghost = new Awareness({ clientID: 3 });
    ghost.setLocalState({ user: "Ghost" });
    applyAwarenessUpdate(b, encodeAwarenessUpdate(ghost, [3]), "remote");
    ghost.destroy();
    expect(b.getStates().has(3)).toBe(true);

    vi.advanceTimersByTime(45_000);
    expect(b.getStates().has(1)).toBe(true); // Ada keeps renewing
    expect(b.getStates().has(3)).toBe(false); // the ghost timed out
  });

  it("never lets another client overwrite its own state", () => {
    const a = new Awareness({ clientID: 1 });
    a.setLocalState({ mine: true });
    applyAwarenessUpdate(
      a,
      new TextEncoder().encode(JSON.stringify([{ client: 1, clock: 99, state: null }])),
      "remote",
    );
    expect(a.getLocalState()).toEqual({ mine: true });
  });

  it("ignores malformed updates", () => {
    const a = new Awareness({ clientID: 1 });
    for (const junk of [
      "nope",
      "{}",
      JSON.stringify([{ client: "x", clock: 1 }]),
      JSON.stringify([{ client: 2, clock: 1 }]), // no state at all
    ]) {
      applyAwarenessUpdate(a, new TextEncoder().encode(junk), "remote");
    }
    expect([...a.getStates().keys()]).toEqual([1]);
  });
});
