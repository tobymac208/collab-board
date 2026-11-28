import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

/**
 * Prometheus metrics, served at GET /metrics (see server.ts).
 *
 * One registry per process. Names follow Prometheus conventions: counters
 * end in _total, durations are in seconds.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: "collab_" });

export const metrics = {
  sockets: new Gauge({
    name: "collab_ws_connections",
    help: "Open WebSocket connections on this instance",
    registers: [registry],
  }),
  requests: new Histogram({
    name: "collab_ws_request_duration_seconds",
    help: "Time to handle a WebSocket request, by type and outcome",
    labelNames: ["type", "outcome"] as const,
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  }),
  eventsSent: new Counter({
    name: "collab_ws_events_sent_total",
    help: "Events pushed to sockets on this instance, by event type",
    labelNames: ["type"] as const,
    registers: [registry],
  }),
  busPublished: new Counter({
    name: "collab_bus_published_total",
    help: "Messages this instance published for other instances",
    registers: [registry],
  }),
  busReceived: new Counter({
    name: "collab_bus_received_total",
    help: "Messages this instance received from other instances",
    registers: [registry],
  }),
  cardTextSaves: new Counter({
    name: "collab_card_text_saves_total",
    help: "Plain-text copies of card text saved, by outcome",
    labelNames: ["outcome"] as const,
    registers: [registry],
  }),
  httpRequests: new Counter({
    name: "collab_http_requests_total",
    help: "HTTP API requests, by route and status",
    labelNames: ["route", "status"] as const,
    registers: [registry],
  }),
};
