import { Redis, type RedisOptions } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtractionQueue } from "../src/queue.js";
import { closedPort, silentServer } from "./redis-endpoints.js";

// The queue must never fail or stall an upload: enqueue resolves false instead of throwing,
// and gives up within its timeout. Redis is faked at the socket level, not by mocking BullMQ.

let cleanups: (() => Promise<unknown> | void)[] = [];

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.restoreAllMocks();
});

// Same client options as src/main.ts.
function client(port: number, extra: RedisOptions = {}): Redis {
  const redis = new Redis({
    host: "127.0.0.1",
    port,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    ...extra,
  });
  redis.on("error", () => {});
  cleanups.push(() => redis.disconnect());
  return redis;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

describe("ExtractionQueue.enqueue", () => {
  it("returns false promptly, without throwing, when Redis has refused connections since the queue was created", async () => {
    // Production default timeout (2s).
    const queue = new ExtractionQueue(client(await closedPort()));

    const { result, ms } = await timed(() => queue.enqueue("version-1"));

    expect(result).toBe(false);
    // Redis being down is known at once (offline queue disabled, connection refused), so an
    // upload must not sit out the whole hung-Redis timeout on every request.
    expect(ms, "enqueue against a refused connection should fail fast").toBeLessThan(1_000);
  });

  it("returns false within its timeout when Redis accepts the connection but never answers", async () => {
    // Answers the connection handshake, then goes silent: the client reports "ready" and the add
    // is written but never answered, a Redis that hangs mid-session. Wait for "ready" first;
    // before it, enqueue takes the reconciler path at once and the timeout isn't involved.
    const server = await silentServer({ answerFirst: 2 });
    cleanups.push(() => server.close());
    const redis = client(server.port, { enableReadyCheck: false });
    if (redis.status !== "ready") await new Promise((resolve) => redis.once("ready", resolve));
    const queue = new ExtractionQueue(redis, 300);

    const { result, ms } = await timed(() => queue.enqueue("version-1"));

    expect(result).toBe(false);
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(1_500);
  });
});
