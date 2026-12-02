import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The brute-force limiter on the edit / trial / comp codes counts in Postgres,
 * so it holds across serverless instances. Real in-process Postgres.
 */

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
const warn = vi.fn();
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn() } }));

const { db, __pg } = (await import("@/db")) as unknown as { db: typeof import("@/db").db; __pg: { exec: (s: string) => Promise<unknown> } };
const schema = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { consumeSharedAttempt, clearSharedAttempts, purgeExpiredRateLimits } = await import("./rate-limit-shared");
const memory = await import("./rate-limit");

beforeEach(async () => {
  warn.mockClear();
  await db.delete(schema.rateLimitBuckets);
});

describe("consumeSharedAttempt", () => {
  it("allows up to the limit, then blocks with a retry time", async () => {
    for (let i = 0; i < 5; i++) expect((await consumeSharedAttempt("editcode:c1:u1", 5)).ok).toBe(true);
    const blocked = await consumeSharedAttempt("editcode:c1:u1", 5);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(600);
  });

  it("is shared: the count lives in the database, not in this instance's memory", async () => {
    // A second serverless instance has an empty in-memory map but sees the same row.
    for (let i = 0; i < 5; i++) await consumeSharedAttempt("trialcode:c1:u1", 5);
    const spy = vi.spyOn(memory, "consumeAttempt");
    expect((await consumeSharedAttempt("trialcode:c1:u1", 5)).ok).toBe(false);
    expect(spy).not.toHaveBeenCalled(); // decided by Postgres, not the per-instance fallback
    const [row] = await db.select().from(schema.rateLimitBuckets).where(eq(schema.rateLimitBuckets.key, "trialcode:c1:u1"));
    expect(row?.count).toBe(6);
    spy.mockRestore();
  });

  it("counts concurrent guesses atomically — a burst can't slip extra attempts through", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => consumeSharedAttempt("burst", 5)));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => !r.ok)).toHaveLength(15);
  });

  it("keys are independent", async () => {
    for (let i = 0; i < 3; i++) await consumeSharedAttempt("a", 3);
    expect((await consumeSharedAttempt("a", 3)).ok).toBe(false);
    expect((await consumeSharedAttempt("b", 3)).ok).toBe(true);
  });

  it("the window restarts once it has expired", async () => {
    for (let i = 0; i < 3; i++) await consumeSharedAttempt("w", 3);
    expect((await consumeSharedAttempt("w", 3)).ok).toBe(false);
    await db.update(schema.rateLimitBuckets).set({ resetAt: new Date(Date.now() - 1000) }).where(eq(schema.rateLimitBuckets.key, "w"));
    expect((await consumeSharedAttempt("w", 3)).ok).toBe(true);
    const [row] = await db.select().from(schema.rateLimitBuckets).where(eq(schema.rateLimitBuckets.key, "w"));
    expect(row?.count).toBe(1);
  });

  it("clearing after a genuine success resets the counter", async () => {
    for (let i = 0; i < 3; i++) await consumeSharedAttempt("c", 3);
    expect((await consumeSharedAttempt("c", 3)).ok).toBe(false);
    await clearSharedAttempts("c");
    expect((await consumeSharedAttempt("c", 3)).ok).toBe(true);
  });

  it("falls back to the in-memory limiter (and says so) if the table isn't there yet", async () => {
    await __pg.exec("drop table rate_limit_buckets");
    const k = `fallback-${Math.random()}`;
    for (let i = 0; i < 2; i++) expect((await consumeSharedAttempt(k, 2)).ok).toBe(true);
    expect((await consumeSharedAttempt(k, 2)).ok).toBe(false); // still throttled, per instance
    expect(warn).toHaveBeenCalledWith("rate_limit.shared_unavailable", expect.anything());
    await __pg.exec(
      'create table rate_limit_buckets (key text primary key not null, count integer not null default 0, reset_at timestamptz not null)',
    );
  });
});

describe("purgeExpiredRateLimits", () => {
  it("drops buckets that expired over a day ago and keeps live ones", async () => {
    await db.insert(schema.rateLimitBuckets).values([
      { key: "old", count: 9, resetAt: new Date(Date.now() - 3 * 86_400_000) },
      { key: "live", count: 1, resetAt: new Date(Date.now() + 60_000) },
    ]);
    expect(await purgeExpiredRateLimits()).toBe(1);
    const rows = await db.select().from(schema.rateLimitBuckets);
    expect(rows.map((r) => r.key)).toEqual(["live"]);
  });
});
