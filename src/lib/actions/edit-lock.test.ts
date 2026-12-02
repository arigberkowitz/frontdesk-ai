import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The staff edit code is short and hand-typed; guessing it is throttled in
 * Postgres (shared by every serverless instance). Real in-process Postgres, the
 * real shared limiter; only auth/cookies are faked.
 */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const grantEditUnlock = vi.fn(async () => {});
vi.mock("@/lib/auth-guard", () => ({
  assertClientAccess: async () => ({ id: "user-1", orgId: ORG.id }),
  grantEditUnlock: (...a: unknown[]) => (grantEditUnlock as (...x: unknown[]) => unknown)(...a),
}));
vi.mock("@/lib/data/clients", () => ({ assertClientInOrg: async () => {} }));
vi.mock("@/lib/crypto", () => ({
  hashEditCode: (id: string, code: string) => `h:${id}:${code}`,
  verifyEditCode: (id: string, code: string, hash: string) => hash === `h:${id}:${code}`,
}));
const ORG = { id: "00000000-0000-4000-8000-000000000001" };

const { db } = (await import("@/db")) as unknown as { db: typeof import("@/db").db };
const schema = await import("@/db/schema");
const { unlockEditingAction } = await import("./edit-lock");

let clientId: string;
beforeEach(async () => {
  grantEditUnlock.mockClear();
  await db.delete(schema.rateLimitBuckets);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG.id, name: "House", kind: "agency" });
  const [c] = await db.insert(schema.clients).values({ orgId: ORG.id, name: "Biz", editCodeHash: "" }).returning();
  clientId = c!.id;
  await db.update(schema.clients).set({ editCodeHash: `h:${clientId}:1234` });
});

const submit = (code: string) => {
  const f = new FormData();
  f.set("clientId", clientId);
  f.set("code", code);
  return unlockEditingAction({ ok: false }, f);
};

describe("unlockEditingAction brute-force limit", () => {
  it("unlocks with the right code", async () => {
    expect((await submit("1234")).ok).toBe(true);
    expect(grantEditUnlock).toHaveBeenCalledTimes(1);
  });

  it("after 5 wrong guesses even the RIGHT code is refused — the limit is in Postgres", async () => {
    for (let i = 0; i < 5; i++) expect((await submit("0000")).error).toMatch(/isn't right/);
    const refused = await submit("1234");
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/Too many incorrect codes/);
    expect(grantEditUnlock).not.toHaveBeenCalled();
    const [row] = await db.select().from(schema.rateLimitBuckets);
    expect(row?.key).toBe(`editcode:${clientId}:user-1`);
    expect(row?.count).toBe(6);
  });

  it("a successful unlock clears the counter", async () => {
    for (let i = 0; i < 3; i++) await submit("0000");
    expect((await submit("1234")).ok).toBe(true);
    expect(await db.select().from(schema.rateLimitBuckets)).toHaveLength(0);
  });
});
