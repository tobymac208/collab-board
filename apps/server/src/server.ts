import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { z } from "zod";
import {
  LoginRequest,
  PROTOCOL_VERSION,
  SignupRequest,
  parseClientMessage,
  salvageRequestId,
  type ApiError,
  type ApiErrorCode,
  type AuthResponse,
  type ServerMessage,
} from "@collab/shared";
import type { ServerConfig } from "./config.ts";
import type { DB } from "./db/schema.ts";
import {
  SESSION_COOKIE,
  clearedSessionCookie,
  createSession,
  deleteSession,
  findSession,
  activeSessionIds,
  isSessionActive,
  readCookie,
  sessionCookie,
  type Session,
} from "./auth/sessions.ts";
import { EmailTakenError, authenticate, createUser } from "./auth/users.ts";
import { StoreError } from "./boards/store.ts";
import { dirtyCardIds, saveCardText as saveCardTextNow } from "./boards/card-docs.ts";
import { handleRequest } from "./ws/handlers.ts";
import { Hub } from "./ws/hub.ts";
import type { Bus } from "./ws/bus.ts";
import { metrics, registry } from "./metrics.ts";

export const WS_PATH = "/ws";

/** Close code sent when the session behind a socket ends (logout). */
export const CLOSE_SESSION_ENDED = 4001;

const MAX_BODY_BYTES = 16 * 1024;
/** Requests a single socket may have queued before we assume it's misbehaving. */
const MAX_PENDING_REQUESTS = 100;

export interface AppServerOptions {
  /**
   * How long after the last edit to a card's text its plain-text copy is
   * refreshed (as a board change). Batches a burst of typing into one change.
   */
  cardTextSaveDelayMs?: number;
  /**
   * How often to check that the sessions behind open sockets are still valid,
   * so idle sockets stop receiving broadcasts once their session ends.
   */
  sessionCheckIntervalMs?: number;
  /** Replaces the card text save, so tests can make it fail. */
  saveCardText?: typeof saveCardTextNow;
  /** How this instance reaches the others (Redis in production); none by default. */
  bus?: Bus;
}

/** Bus channel announcing ended sessions, so every instance disconnects their sockets. */
const SESSIONS_CHANNEL = "sessions:ended";

/** HTTP routes counted by name in metrics; anything else counts as "other". */
const METRIC_ROUTES = new Set([
  "GET /health",
  "GET /metrics",
  "POST /auth/signup",
  "POST /auth/login",
  "POST /auth/logout",
  "GET /auth/me",
]);

/** Longest wait between retries of a failed card text save. */
const MAX_TEXT_RETRY_MS = 30_000;

export const OUTDATED_CLIENT_MESSAGE =
  "This page is out of date. Reload it to keep editing; your board is safe.";

/** Board change types that require an opId since protocol v5. */
const CHANGE_TYPES = new Set([
  "rename_board",
  "create_column",
  "rename_column",
  "move_column",
  "delete_column",
  "create_card",
  "update_card", // removed in v6; an old tab sending it should reload too
  "move_card",
  "delete_card",
]);

/** A board change from a client older than protocol v5 (no opId). */
function isLegacyChange(raw: string): boolean {
  try {
    const msg = JSON.parse(raw) as { type?: unknown; opId?: unknown } | null;
    if (typeof msg?.type !== "string" || !CHANGE_TYPES.has(msg.type)) return false;
    return msg.opId === undefined || msg.type === "update_card";
  } catch {
    return false;
  }
}

function send(socket: WebSocket, message: ServerMessage): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    // Requiring JSON also forces a CORS preflight for cross-origin callers.
    throw new HttpError(415, "bad_request", "expected application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "bad_request", "body too large");
    chunks.push(chunk);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "bad_request", "invalid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".");
    throw new HttpError(400, "bad_request", `${field ? `${field}: ` : ""}${issue?.message}`);
  }
  return parsed.data;
}

/**
 * Creates the HTTP + WebSocket server without starting it, so tests can
 * listen on an ephemeral port and shut it down cleanly.
 */
export function createAppServer(
  config: ServerConfig,
  db: DB,
  {
    sessionCheckIntervalMs = 60_000,
    cardTextSaveDelayMs = 1_000,
    saveCardText: saveCardTextStore = saveCardTextNow,
    bus,
  }: AppServerOptions = {},
): { http: Server; wss: WebSocketServer; hub: Hub; flushCardText: () => Promise<void> } {
  const isAllowedOrigin = (origin: string | undefined) =>
    config.allowedOrigins.length === 0 || (!!origin && config.allowedOrigins.includes(origin));

  const hub = new Hub(bus);

  // ---- card text: refresh the plain-text copy shortly after edits ------------

  const textTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Failed saves in a row, per card, for backing off retries. */
  const textFailures = new Map<string, number>();
  let stopped = false;

  function scheduleTextSave(cardId: string, delayMs: number): void {
    clearTimeout(textTimers.get(cardId));
    const timer = setTimeout(() => void saveCardText(cardId), delayMs);
    timer.unref();
    textTimers.set(cardId, timer);
  }

  /**
   * Saves a card's plain-text copy. On failure the card stays dirty (the
   * database still says so) and the save is retried with growing delays up
   * to MAX_TEXT_RETRY_MS. Each attempt reads the document as it is then, so
   * edits made meanwhile are included.
   */
  async function saveCardText(cardId: string): Promise<void> {
    textTimers.delete(cardId);
    try {
      const event = await saveCardTextStore(db, cardId);
      textFailures.delete(cardId);
      metrics.cardTextSaves.inc({ outcome: "ok" });
      if (event && "card" in event) hub.toBoard(event.card.boardId, event);
    } catch (err) {
      metrics.cardTextSaves.inc({ outcome: "failed" });
      const failures = (textFailures.get(cardId) ?? 0) + 1;
      textFailures.set(cardId, failures);
      const delay = Math.min(MAX_TEXT_RETRY_MS, cardTextSaveDelayMs * 2 ** failures);
      console.error(
        `saving card ${cardId} text failed (${failures} in a row); retrying in ${delay}ms`,
        err,
      );
      // A newer edit may already have scheduled a save; that one will do.
      if (!stopped && !textTimers.has(cardId)) scheduleTextSave(cardId, delay);
    }
  }

  const saveCardTextSoon = (cardId: string) => scheduleTextSave(cardId, cardTextSaveDelayMs);

  /** Saves every pending copy now (shutdown), and any left dirty by a crash. */
  async function flushCardText(): Promise<void> {
    for (const timer of textTimers.values()) clearTimeout(timer);
    const ids = new Set([...textTimers.keys(), ...(await dirtyCardIds(db))]);
    for (const id of ids) await saveCardText(id);
  }

  // Copies left behind by a previous run that stopped mid-burst.
  void flushCardText().catch((err: unknown) => console.error("card text recovery failed", err));

  /** Open sockets per session, so logging out also disconnects them. */
  const socketsBySession = new Map<string, Set<WebSocket>>();

  function endSession(sessionId: string, reason: string): void {
    for (const socket of socketsBySession.get(sessionId) ?? []) {
      hub.remove(socket); // stop broadcasts now, not after the close handshake
      socket.close(CLOSE_SESSION_ENDED, reason);
    }
  }

  // A logout handled by another instance disconnects this one's sockets too.
  hub.bus
    .subscribe(SESSIONS_CHANNEL, (payload) => {
      const sessionId = (payload as { sessionId?: unknown } | null)?.sessionId;
      if (typeof sessionId === "string") endSession(sessionId, "logged out");
    })
    .catch(() => {}); // logged by the bus; the periodic session check still applies

  // ---- HTTP API ------------------------------------------------------------

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (req.method === "GET" && pathname === "/metrics") {
      // Optionally protected, for when the port is reachable from outside.
      if (config.metricsToken && req.headers.authorization !== `Bearer ${config.metricsToken}`) {
        throw new HttpError(401, "unauthenticated", "metrics token required");
      }
      res.writeHead(200, { "content-type": registry.contentType });
      res.end(await registry.metrics());
      return;
    }

    if (!pathname.startsWith("/auth/")) {
      res.writeHead(404).end();
      return;
    }

    // CORS: the web app runs on a different origin and sends cookies.
    // Browsers omit Origin on same-origin GETs, so only reject a present,
    // unknown Origin. This also blocks cross-site form posts (CSRF).
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      throw new HttpError(403, "forbidden", "origin not allowed");
    }
    if (origin !== undefined) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-credentials", "true");
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }

    const token = readCookie(req.headers.cookie, SESSION_COOKIE);

    const startSession = async (userId: string) => {
      const { token: newToken } = await createSession(db, userId);
      return { "set-cookie": sessionCookie(newToken, config.cookieSecure) };
    };

    const key = `${req.method} ${pathname}`;
    switch (key) {
      case "POST /auth/signup": {
        const body = await readJson(req, SignupRequest);
        let user;
        try {
          user = await createUser(db, body);
        } catch (err) {
          if (err instanceof EmailTakenError) throw new HttpError(409, "email_taken", err.message);
          throw err;
        }
        sendJson(res, 201, { user } satisfies AuthResponse, await startSession(user.id));
        return;
      }
      case "POST /auth/login": {
        const body = await readJson(req, LoginRequest);
        const user = await authenticate(db, body.email, body.password);
        if (!user) throw new HttpError(401, "invalid_credentials", "wrong email or password");
        sendJson(res, 200, { user } satisfies AuthResponse, await startSession(user.id));
        return;
      }
      case "POST /auth/logout": {
        if (token) {
          const sessionId = await deleteSession(db, token);
          endSession(sessionId, "logged out");
          hub.bus.publish(SESSIONS_CHANNEL, { sessionId });
        }
        res.writeHead(204, { "set-cookie": clearedSessionCookie(config.cookieSecure) }).end();
        return;
      }
      case "GET /auth/me": {
        const session = token ? await findSession(db, token) : null;
        if (!session) throw new HttpError(401, "unauthenticated", "not logged in");
        sendJson(res, 200, { user: session.user } satisfies AuthResponse);
        return;
      }
      default:
        throw new HttpError(404, "not_found", "no such endpoint");
    }
  }

  const http = createServer((req, res) => {
    // Parsed here, safely: a malformed request target must not throw inside
    // an event listener (that would crash the process).
    let key = "other";
    try {
      key = `${req.method} ${new URL(req.url ?? "/", "http://localhost").pathname}`;
    } catch {
      // stays "other"
    }
    res.on("finish", () => {
      metrics.httpRequests.inc({
        route: METRIC_ROUTES.has(key) ? key : "other",
        status: String(res.statusCode),
      });
    });
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.code, message: err.message } satisfies ApiError);
        return;
      }
      console.error("unhandled HTTP error", err);
      sendJson(res, 500, { error: "internal", message: "internal error" } satisfies ApiError);
    });
  });

  // ---- WebSocket -----------------------------------------------------------

  // Room for a card text document after a long offline session.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  const reject = (socket: Duplex, status: string) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname !== WS_PATH) {
      socket.destroy();
      return;
    }
    // Browsers always send Origin; rejecting unknown origins blocks
    // cross-site WebSocket hijacking from other pages.
    if (!isAllowedOrigin(req.headers.origin)) {
      reject(socket, "403 Forbidden");
      return;
    }
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    const session = token ? await findSession(db, token) : null;
    if (!session) {
      reject(socket, "401 Unauthorized");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, session));
  }

  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    upgrade(req, socket, head).catch((err: unknown) => {
      console.error("WebSocket upgrade failed", err);
      reject(socket, "500 Internal Server Error");
    });
  });

  wss.on("connection", (socket: WebSocket, _req: IncomingMessage, session: Session) => {
    const sessionSockets = socketsBySession.get(session.id) ?? new Set();
    sessionSockets.add(socket);
    socketsBySession.set(session.id, sessionSockets);
    hub.add(socket, session.user);
    socket.on("close", () => {
      hub.remove(socket);
      sessionSockets.delete(socket);
      if (sessionSockets.size === 0) socketsBySession.delete(session.id);
    });

    send(socket, {
      type: "welcome",
      protocolVersion: PROTOCOL_VERSION,
      connectionId: randomUUID(),
      user: session.user,
    });

    /** Set once the session has ended; queued messages are then dropped. */
    let sessionEnded = false;

    async function handleMessage(raw: string): Promise<void> {
      if (sessionEnded) return;
      const parsed = parseClientMessage(raw);
      if (!parsed.ok) {
        const requestId = salvageRequestId(raw);
        send(socket, {
          type: "error",
          ...(requestId ? { requestId } : {}),
          code: "bad_message",
          // A tab still running an older version of the app sends board
          // changes without an opId. Tell the person what to do about it.
          message: isLegacyChange(raw) ? OUTDATED_CLIENT_MESSAGE : parsed.error,
        });
        return;
      }
      const msg = parsed.value;
      if (msg.type === "ping") {
        send(socket, { type: "pong", sentAt: msg.sentAt, serverTime: Date.now() });
        return;
      }
      const stopTimer = metrics.requests.startTimer({ type: msg.type });
      let outcome = "ok";
      try {
        // The cookie was checked at upgrade time, but the session may since
        // have expired or been deleted (by a logout this server didn't see,
        // say). Recheck before every request that touches data.
        if (!(await isSessionActive(db, session.id))) {
          sessionEnded = true;
          socket.close(CLOSE_SESSION_ENDED, "session ended");
          return;
        }
        const events = await handleRequest(
          { db, hub, user: session.user, socket, saveCardTextSoon },
          msg,
        );
        for (const event of events) send(socket, { ...event, requestId: msg.requestId });
        send(socket, { type: "ack", requestId: msg.requestId });
      } catch (err) {
        outcome = err instanceof StoreError ? err.code : "internal";
        if (err instanceof StoreError) {
          send(socket, {
            type: "error",
            requestId: msg.requestId,
            code: err.code,
            message: err.message,
          });
          return;
        }
        console.error(`request ${msg.type} failed`, err);
        send(socket, {
          type: "error",
          requestId: msg.requestId,
          code: "internal",
          message: "internal error",
        });
      } finally {
        stopTimer({ outcome });
      }
    }

    // Handle one message at a time, so replies arrive in request order and a
    // client's own writes never race each other.
    let queue = Promise.resolve();
    let pending = 0;
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        send(socket, {
          type: "error",
          code: "unsupported",
          message: "binary frames not supported",
        });
        return;
      }
      if (++pending > MAX_PENDING_REQUESTS) {
        socket.close(1008, "too many pending requests");
        return;
      }
      const raw = data.toString();
      queue = queue
        .then(() => handleMessage(raw))
        .finally(() => {
          pending--;
        });
    });
  });

  // ---- ending sessions on idle sockets ------------------------------------
  //
  // Requests recheck the session, but a socket that only listens would keep
  // receiving board broadcasts after its session expired or was deleted
  // elsewhere. Check every connected session periodically, in one query.

  async function closeEndedSessions(): Promise<void> {
    const checked = [...socketsBySession.keys()];
    const active = await activeSessionIds(db, checked);
    // Only act on sessions we asked about; new ones may have connected meanwhile.
    for (const sessionId of checked) {
      if (active.has(sessionId)) continue;
      endSession(sessionId, "session ended");
    }
  }

  const sessionCheck = setInterval(() => {
    closeEndedSessions().catch((err: unknown) => console.error("session check failed", err));
  }, sessionCheckIntervalMs);
  sessionCheck.unref();
  http.on("close", () => {
    clearInterval(sessionCheck);
    hub.stop();
    stopped = true;
    for (const timer of textTimers.values()) clearTimeout(timer);
  });

  return { http, wss, hub, flushCardText };
}
