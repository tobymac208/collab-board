import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  editText,
  newCardDoc,
  onDocUpdate,
  seedUpdate,
  applyUpdate,
  toBase64,
  type ServerMessage,
} from "@collab/shared";
import { CLOSE_SESSION_ENDED } from "../server.ts";
import {
  login,
  only,
  signup,
  startServer,
  useTestDb,
  type TestClient,
  type TestServer,
} from "../test/harness.ts";
import { MemoryBusNetwork } from "./bus.ts";

// Two server instances sharing one database, talking over an in-memory bus
// (the same interface Redis provides in production).

const getDb = useTestDb();
let a: TestServer;
let b: TestServer;
const clients: TestClient[] = [];

beforeEach(async () => {
  const network = new MemoryBusNetwork();
  a = await startServer(getDb(), [], { bus: network.connect() });
  b = await startServer(getDb(), [], { bus: network.connect() });
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await Promise.all([a.close(), b.close()]);
});

async function connect(server: TestServer, cookie: string) {
  const client = await login(server, cookie);
  clients.push(client);
  return client;
}

/** Reads messages until one matches (bus delivery is asynchronous). */
async function waitFor(
  client: TestClient,
  match: (m: ServerMessage) => boolean,
  timeoutMs = 2000,
): Promise<ServerMessage> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("timed out waiting for message");
    const msg = await Promise.race([
      client.next(),
      new Promise<null>((r) => setTimeout(() => r(null), remaining)),
    ]);
    if (msg === null) throw new Error("timed out waiting for message");
    if (match(msg)) return msg;
  }
}

/** Alice on instance A and Bob on instance B, both viewing a shared board. */
async function setup() {
  const aliceAccount = await signup(a);
  const bobAccount = await signup(b);
  const alice = await connect(a, aliceAccount.cookie);
  const bob = await connect(b, bobAccount.cookie);
  const { board } = only(
    await alice.request({ type: "create_board", name: "Across" }),
    "board_upserted",
  );
  await alice.request({ type: "add_member", boardId: board.id, email: bobAccount.user.email });
  const snap = only(
    await alice.request({ type: "open_board", boardId: board.id }),
    "board_snapshot",
  );
  await bob.request({ type: "open_board", boardId: board.id });
  return { alice, bob, aliceAccount, bobAccount, board, column: snap.columns[0]! };
}

const viewerNames = (m: ServerMessage) =>
  m.type === "presence" ? m.viewers.map((v) => v.userId).sort() : null;

describe("several server instances", () => {
  it("delivers a board change made on one instance to viewers on the other", async () => {
    const { alice, bob, column } = await setup();
    const reply = only(
      await alice.request({ type: "create_card", columnId: column.id, title: "from A" }),
      "card_upserted",
    );
    const seen = await waitFor(bob, (m) => m.type === "card_upserted");
    expect(seen).toEqual({ type: "card_upserted", card: reply.card, revision: reply.revision });
  });

  it("tells a user on the other instance about a board shared with them", async () => {
    const aliceAccount = await signup(a);
    const bobAccount = await signup(b);
    const alice = await connect(a, aliceAccount.cookie);
    const bob = await connect(b, bobAccount.cookie);
    const { board } = only(
      await alice.request({ type: "create_board", name: "Shared later" }),
      "board_upserted",
    );
    await alice.request({ type: "add_member", boardId: board.id, email: bobAccount.user.email });
    const seen = await waitFor(bob, (m) => m.type === "board_upserted");
    expect(seen).toMatchObject({ board: { id: board.id } });
  });

  it("shows viewers from both instances in presence, and drops them when they leave", async () => {
    const { alice, bob, aliceAccount, bobAccount, board } = await setup();
    const both = [aliceAccount.user.id, bobAccount.user.id].sort();
    await waitFor(alice, (m) => JSON.stringify(viewerNames(m)) === JSON.stringify(both));
    await waitFor(bob, (m) => JSON.stringify(viewerNames(m)) === JSON.stringify(both));

    await bob.request({ type: "focus_card", boardId: board.id, cardId: null });
    await bob.request({ type: "close_board", boardId: board.id });
    await waitFor(
      alice,
      (m) => JSON.stringify(viewerNames(m)) === JSON.stringify([aliceAccount.user.id]),
    );
  });

  it("relays card text edits between instances", async () => {
    const { alice, bob, board, column } = await setup();
    const { card } = only(
      await alice.request({ type: "create_card", columnId: column.id, title: "Doc" }),
      "card_upserted",
    );
    await waitFor(bob, (m) => m.type === "card_upserted");
    const doc = newCardDoc();
    applyUpdate(doc, seedUpdate("Doc", ""));
    let update: Uint8Array | undefined;
    onDocUpdate(doc, (u) => (update = u));
    editText(doc, "description", 0, 0, "typed on A");
    await alice.request({
      type: "card_doc_update",
      boardId: board.id,
      cardId: card.id,
      update: toBase64(update!),
    });
    const relayed = await waitFor(bob, (m) => m.type === "card_doc_update");
    expect(relayed).toMatchObject({ cardId: card.id, update: toBase64(update!) });
  });

  it("disconnects a user's sockets on every instance when they log out", async () => {
    const account = await signup(a);
    const onA = await connect(a, account.cookie);
    const onB = await connect(b, account.cookie);
    const closedB = new Promise<number>((r) => onB.ws.once("close", (code) => r(code)));
    const closedA = new Promise<number>((r) => onA.ws.once("close", (code) => r(code)));
    const res = await fetch(`http://${a.base}/auth/logout`, {
      method: "POST",
      headers: { cookie: account.cookie },
    });
    expect(res.status).toBe(204);
    expect(await closedA).toBe(CLOSE_SESSION_ENDED);
    expect(await closedB).toBe(CLOSE_SESSION_ENDED);
  });

  it("stops sending a deleted board's events on every instance", async () => {
    const { alice, bob, board } = await setup();
    await alice.request({ type: "delete_board", boardId: board.id });
    await waitFor(bob, (m) => m.type === "board_deleted");
    // Bob's instance has dropped the board: reopening it is refused.
    await expect(bob.request({ type: "open_board", boardId: board.id })).rejects.toThrow();
  });
});

describe("metrics", () => {
  it("serves Prometheus metrics, counting requests and events", async () => {
    const { alice, column } = await setup();
    await alice.request({ type: "create_card", columnId: column.id, title: "counted" });
    const res = await fetch(`http://${a.base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    expect(text).toMatch(/collab_ws_request_duration_seconds_count\{[^}]*type="create_card"/);
    expect(text).toMatch(/collab_ws_events_sent_total\{type="card_upserted"\} \d+/);
    expect(text).toMatch(/collab_bus_published_total \d+/);
    expect(text).toContain("collab_ws_connections");
  });

  it("requires the token when one is configured", async () => {
    const secured = await startServer(getDb(), [], {}, { metricsToken: "s3cret" });
    try {
      expect((await fetch(`http://${secured.base}/metrics`)).status).toBe(401);
      const wrong = await fetch(`http://${secured.base}/metrics`, {
        headers: { authorization: "Bearer nope" },
      });
      expect(wrong.status).toBe(401);
      const ok = await fetch(`http://${secured.base}/metrics`, {
        headers: { authorization: "Bearer s3cret" },
      });
      expect(ok.status).toBe(200);
    } finally {
      await secured.close();
    }
  });
});
