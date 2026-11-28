/**
 * Load test: simulated people editing shared boards across server instances.
 *
 *   pnpm --filter @collab/server load-test -- \
 *     --targets http://localhost:4000,http://localhost:4001 \
 *     --users 60 --per-board 6 --rate 2 --duration 30
 *
 * Signs up `users` accounts, spread round-robin over the targets, and groups
 * them into boards of `per-board` people (so each board has viewers on
 * several instances). Each person then makes `rate` changes a second
 * (mostly new cards, some moves) for `duration` seconds.
 *
 * Reports, with p50/p95/p99/max:
 *   - request latency: send -> ack, as the person making the change sees it
 *   - fan-out latency: send -> arrival at every other viewer of the board
 *     (all on one machine, so one clock), which crosses instances via Redis
 * and counts errors, dropped connections and missed deliveries.
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import WebSocket from "ws";

const { values: args } = parseArgs({
  options: {
    targets: { type: "string", default: "http://localhost:4000" },
    users: { type: "string", default: "40" },
    "per-board": { type: "string", default: "4" },
    rate: { type: "string", default: "2" },
    duration: { type: "string", default: "20" },
    origin: { type: "string", default: "http://localhost:3000" },
  },
});

/** Exits with a message unless `text` is a plain decimal number meeting the contract. */
function numberArg(name: string, text: string, integer: boolean): number {
  // Number("") is 0 and Number("0x10") is 16: accept only plain decimals.
  const pattern = integer ? /^\d+$/ : /^\d+(\.\d+)?$/;
  const value = Number(text);
  if (!pattern.test(text.trim()) || !Number.isFinite(value) || value <= 0) {
    console.error(`--${name} must be a positive ${integer ? "integer" : "number"}, got "${text}"`);
    process.exit(2);
  }
  return value;
}

const targets = args.targets
  .split(",")
  .map((t) => t.trim().replace(/\/$/, ""))
  .filter(Boolean);
if (targets.length === 0) {
  console.error("--targets needs at least one server URL");
  process.exit(2);
}
const userCount = numberArg("users", args.users, true);
const perBoard = numberArg("per-board", args["per-board"], true);
const rate = numberArg("rate", args.rate, false);
const durationS = numberArg("duration", args.duration, false);
const origin = args.origin;

/** A request with no ack or error by then counts as failed. */
const REQUEST_TIMEOUT_MS = 10_000;

interface Person {
  index: number;
  target: string;
  email: string;
  cookie: string;
  ws?: WebSocket;
  boardId?: string;
  columnIds: string[];
  ownCards: string[];
  /** Cards this person has seen arrive, so moves aren't counted as new deliveries. */
  seen: Set<string>;
  pending: Map<string, { settle: (msg: Msg) => void }>;
}

type Msg = { type: string; requestId?: string; [key: string]: unknown };

const requestLatencies: number[] = [];
const fanoutLatencies: number[] = [];
let errors = 0;
let timeouts = 0;
let disconnects = 0;
let expectedDeliveries = 0;
let deliveries = 0;
let requestCounter = 0;

async function signup(index: number): Promise<Person> {
  const target = targets[index % targets.length]!;
  const email = `load-${Date.now()}-${index}-${randomUUID().slice(0, 8)}@example.com`;
  const res = await fetch(`${target}/auth/signup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password: "load test password", displayName: `Load ${index}` }),
  });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${await res.text()}`);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return {
    index,
    target,
    email,
    cookie,
    columnIds: [],
    ownCards: [],
    seen: new Set(),
    pending: new Map(),
  };
}

function connect(person: Person): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${person.target.replace(/^http/, "ws")}/ws`, {
      headers: { cookie: person.cookie },
      origin,
    });
    person.ws = ws;
    ws.on("message", (data) => onMessage(person, JSON.parse(data.toString()) as Msg, resolve));
    ws.on("error", reject);
    ws.on("close", () => {
      if (!stopping) disconnects++;
      // Nothing more will arrive: fail whatever this person was waiting on.
      for (const { settle } of [...person.pending.values()]) {
        settle({ type: "error", code: "disconnected" });
      }
    });
  });
}

function onMessage(person: Person, msg: Msg, welcomed: () => void): void {
  if (msg.type === "welcome") return welcomed();
  if (msg.type === "card_upserted" && !msg.requestId) {
    // A new card by someone else, relayed to us: how long did it take?
    // (Moves resend the card; only its first arrival counts.)
    const card = msg.card as { id: string; title?: string };
    const sentAt = Number(/^lt:(\d+(?:\.\d+)?)/.exec(card.title ?? "")?.[1]);
    if (sentAt && !person.seen.has(card.id)) {
      person.seen.add(card.id);
      fanoutLatencies.push(performance.timeOrigin + performance.now() - sentAt);
      deliveries++;
    }
  }
  if (msg.requestId && (msg.type === "ack" || msg.type === "error")) {
    person.pending.get(msg.requestId)?.settle(msg);
  }
  // Events tagged with a requestId are the reply; keep what we need.
  if (msg.requestId && msg.type === "board_upserted") {
    person.boardId ??= (msg.board as { id: string }).id;
  }
  if (msg.requestId && msg.type === "board_snapshot") {
    person.columnIds = (msg.columns as { id: string }[]).map((c) => c.id);
  }
  if (msg.requestId && msg.type === "card_upserted") {
    person.ownCards.push((msg.card as { id: string }).id);
  }
}

/**
 * Sends a request and resolves with its ack or error. Always settles: on a
 * reply, after REQUEST_TIMEOUT_MS, or when the socket closes (both counted
 * as errors), so the run can finish and report.
 */
function request(person: Person, body: Record<string, unknown>, measure = false): Promise<Msg> {
  const requestId = `r${++requestCounter}`;
  const sentAt = performance.now();
  return new Promise((resolve) => {
    const settle = (msg: Msg) => {
      if (!person.pending.delete(requestId)) return; // already settled
      clearTimeout(deadline);
      if (msg.type === "error") {
        errors++;
        if (msg.code === "timeout") timeouts++;
      } else if (measure) {
        requestLatencies.push(performance.now() - sentAt);
      }
      resolve(msg);
    };
    const deadline = setTimeout(
      () => settle({ type: "error", code: "timeout" }),
      REQUEST_TIMEOUT_MS,
    );
    person.pending.set(requestId, { settle });
    if (person.ws?.readyState === WebSocket.OPEN) {
      person.ws.send(JSON.stringify({ opId: randomUUID(), ...body, requestId }));
    } else {
      settle({ type: "error", code: "disconnected" });
    }
  });
}

let stopping = false;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function summary(name: string, values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const f = (n: number) => `${n.toFixed(1)}ms`.padStart(9);
  return `${name.padEnd(18)} n=${String(sorted.length).padStart(6)}  p50 ${f(percentile(sorted, 50))}  p95 ${f(percentile(sorted, 95))}  p99 ${f(percentile(sorted, 99))}  max ${f(sorted.at(-1) ?? NaN)}`;
}

async function main(): Promise<void> {
  console.log(
    `${userCount} users over ${targets.length} instance(s), ${perBoard} per board, ${rate} changes/s each, ${durationS}s`,
  );

  // Sign up in small batches (scrypt is deliberately slow).
  const people: Person[] = [];
  for (let i = 0; i < userCount; i += 10) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(10, userCount - i) }, (_, k) => signup(i + k)),
    );
    people.push(...batch);
  }
  await Promise.all(people.map(connect));

  // Group into boards: the first person of each group creates it and adds the rest.
  const groups: Person[][] = [];
  for (let i = 0; i < people.length; i += perBoard) groups.push(people.slice(i, i + perBoard));
  for (const group of groups) {
    const owner = group[0]!;
    await request(owner, { type: "create_board", name: `Load ${owner.index}` });
    for (const member of group.slice(1)) {
      await request(owner, { type: "add_member", boardId: owner.boardId, email: member.email });
      member.boardId = owner.boardId;
    }
    for (const person of group)
      await request(person, { type: "open_board", boardId: owner.boardId });
  }
  await new Promise((r) => setTimeout(r, 500)); // let presence settle

  console.log("running...");
  const endAt = Date.now() + durationS * 1000;
  const intervalMs = 1000 / rate;
  await Promise.all(
    groups.flatMap((group) =>
      group.map(async (person) => {
        await new Promise((r) => setTimeout(r, Math.random() * intervalMs)); // stagger
        while (Date.now() < endAt && person.ws?.readyState === WebSocket.OPEN) {
          const started = Date.now();
          if (person.ownCards.length > 0 && Math.random() < 0.3) {
            const cardId = person.ownCards[Math.floor(Math.random() * person.ownCards.length)];
            const toColumnId =
              person.columnIds[Math.floor(Math.random() * person.columnIds.length)];
            await request(
              person,
              { type: "move_card", cardId, toColumnId, afterId: null, beforeId: null },
              true,
            );
          } else {
            const sentAt = performance.timeOrigin + performance.now();
            expectedDeliveries += group.length - 1;
            await request(
              person,
              { type: "create_card", columnId: person.columnIds[0], title: `lt:${sentAt}` },
              true,
            );
          }
          await new Promise((r) => setTimeout(r, Math.max(0, intervalMs - (Date.now() - started))));
        }
      }),
    ),
  );

  await new Promise((r) => setTimeout(r, 1000)); // let the last broadcasts arrive
  stopping = true;
  for (const person of people) person.ws?.close();

  const total = requestLatencies.length;
  console.log("");
  console.log(summary("request (ack)", requestLatencies));
  console.log(summary("fan-out (others)", fanoutLatencies));
  console.log(
    `throughput         ${(total / durationS).toFixed(1)} changes/s, ${(deliveries / durationS).toFixed(1)} deliveries/s`,
  );
  console.log(
    `errors ${errors} (${timeouts} timed out), dropped connections ${disconnects}, missed deliveries ${expectedDeliveries - deliveries} of ${expectedDeliveries}`,
  );
  process.exit(errors > 0 || disconnects > 0 || deliveries < expectedDeliveries ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
