import { afterEach, describe, expect, it } from "vitest";
import { RedisBus } from "./bus.ts";

// Runs against a real Redis when TEST_REDIS_URL is set (CI, or locally with
// `pnpm db:up`); skipped otherwise.
const url = process.env.TEST_REDIS_URL;

describe.skipIf(!url)("RedisBus", () => {
  const buses: RedisBus[] = [];
  afterEach(async () => {
    await Promise.all(buses.splice(0).map((b) => b.close()));
  });

  async function bus() {
    const b = await RedisBus.connect(url!, (err) => {
      throw err;
    });
    buses.push(b);
    return b;
  }

  /** Resolves with the next message on a channel. */
  const nextOn = (b: RedisBus, channel: string) =>
    new Promise<unknown>((resolve) => b.subscribe(channel, resolve));

  it("delivers to other instances but not back to the sender", async () => {
    const [one, two] = [await bus(), await bus()];
    const channel = `test:${crypto.randomUUID()}`;
    const echoes: unknown[] = [];
    one.subscribe(channel, (m) => echoes.push(m));
    const received = nextOn(two, channel);
    await new Promise((r) => setTimeout(r, 50)); // let the subscriptions land
    one.publish(channel, { hello: "world" });
    expect(await received).toEqual({ hello: "world" });
    await new Promise((r) => setTimeout(r, 50));
    expect(echoes).toEqual([]);
  });

  it("stops delivering after unsubscribe", async () => {
    const [one, two] = [await bus(), await bus()];
    const channel = `test:${crypto.randomUUID()}`;
    const got: unknown[] = [];
    two.subscribe(channel, (m) => got.push(m));
    await new Promise((r) => setTimeout(r, 50));
    two.unsubscribe(channel);
    await new Promise((r) => setTimeout(r, 50));
    one.publish(channel, 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(got).toEqual([]);
  });
});
