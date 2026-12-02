import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The comp code grants free service forever, so guessing it is throttled in
 * Postgres (shared across serverless instances), per business AND per user.
 */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/env", () => ({ env: { COMP_ACCESS_CODE: "FRIENDS-ONLY", APP_URL: "https://app.test" }, integrations: {} }));
vi.mock("@/lib/data/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/data/clients", () => ({ assertClientInOrg: async () => {} }));
vi.mock("@/lib/agent-publish", () => ({ syncAgentPrompt: vi.fn(async () => {}) }));
vi.mock("@/lib/notifier", () => ({ notifier: { sendEmail: vi.fn(async () => ({ ok: true })) } }));
const ORG = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-0000000000aa";
vi.mock("@/lib/auth-guard", () => ({
  requireClientOwner: async () => ({ ok: true, user: { id: USER, orgId: ORG, role: "owner" } }),
  requireOperator: async () => ({ ok: true, user: { id: "op" } }),
}));

const { db } = (await import("@/db")) as unknown as { db: typeof import("@/db").db };
const schema = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { requestTrialAction } = await import("./trial");

const clientIds: string[] = [];
beforeEach(async () => {
  clientIds.length = 0;
  await db.delete(schema.rateLimitBuckets);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG, name: "House", kind: "agency", trialAccessCode: "FD-REAL12" });
  for (let i = 0; i < 4; i++) {
    const [c] = await db.insert(schema.clients).values({ orgId: ORG, name: `Biz ${i}`, status: "paused" }).returning();
    clientIds.push(c!.id);
  }
});

const submit = (clientId: string, code: string) => {
  const f = new FormData();
  f.set("clientId", clientId);
  f.set("code", code);
  return requestTrialAction({ ok: false }, f);
};

describe("trial / comp code brute-force limit", () => {
  it("the comp code works when it's right", async () => {
    expect((await submit(clientIds[0]!, "friends-only")).ok).toBe(true);
    const c = await db.query.clients.findFirst({ where: eq(schema.clients.id, clientIds[0]!) });
    expect(c?.status).toBe("live");
    expect(c?.setupFlags?.comped).toBe(true);
  });

  it("5 wrong guesses lock the business out — even the right comp code — counted in Postgres", async () => {
    for (let i = 0; i < 5; i++) expect((await submit(clientIds[0]!, `GUESS${i}`)).error).toMatch(/isn't valid/);
    const refused = await submit(clientIds[0]!, "FRIENDS-ONLY");
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/Too many incorrect codes/);
    const c = await db.query.clients.findFirst({ where: eq(schema.clients.id, clientIds[0]!) });
    expect(c?.setupFlags?.comped).toBeUndefined();
  });

  it("hopping between businesses doesn't reset the budget: the same user is capped per hour overall", async () => {
    // 3 wrong guesses on each of 4 businesses, then 3 more (≤5 per business): 15 in the hour.
    for (const id of clientIds) for (let i = 0; i < 3; i++) await submit(id, `X${i}`);
    for (let i = 0; i < 2; i++) await submit(clientIds[0]!, `Y${i}`);
    await submit(clientIds[1]!, "Y9");
    // Every per-business bucket is still under 5, but the user's hourly budget is spent.
    const r = await submit(clientIds[1]!, "FRIENDS-ONLY");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Too many incorrect codes/);
  });
});
