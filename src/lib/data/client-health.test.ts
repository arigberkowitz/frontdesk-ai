import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { getClientHealthMap } = await import("./client-health");

const NOW = new Date("2026-12-02T15:00:00Z");

async function seed() {
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const base = { orgId: org!.id, status: "live" as const, retellPhoneNumber: "+14155550100" };
  const [busy] = await db
    .insert(schema.clients)
    .values({ ...base, name: "Busy", setupFlags: { forwardingVerifiedAt: "2026-11-30T00:00:00Z" } })
    .returning();
  const [quiet] = await db.insert(schema.clients).values({ ...base, name: "Quiet" }).returning();
  await db.insert(schema.subscriptions).values({ clientId: busy!.id, plan: "backup", status: "active", currentPeriodEnd: new Date("2026-12-20T00:00:00Z") });
  await db.insert(schema.calls).values([
    { clientId: busy!.id, retellCallId: "c1", startAt: new Date("2026-12-02T13:00:00Z"), durationSec: 600 },
    { clientId: busy!.id, retellCallId: "c2", startAt: new Date("2026-12-01T09:00:00Z"), durationSec: 90 },
  ] as (typeof schema.calls.$inferInsert)[]);
  return { all: [busy!, quiet!], busy: busy!, quiet: quiet! };
}

beforeEach(async () => {
  await db.delete(schema.calls);
  await db.delete(schema.subscriptions);
  await db.delete(schema.clients);
});

describe("getClientHealthMap", () => {
  it("reports last call, forwarding, and minutes against the plan, per client", async () => {
    const { all, busy, quiet } = await seed();
    const map = await getClientHealthMap(all, NOW);

    const b = map.get(busy.id)!;
    expect(b.lastCall.text).toBe("2h ago");
    expect(b.forwarding.text).toBe("Verified");
    expect(b.minutes.text).toBe("12 / 200 min"); // 600s + 90s = 11.5 → 12 min, Rescue's 200
    expect(b.calendar.text).toBe("Not connected");

    const q = map.get(quiet.id)!;
    expect(q.lastCall).toMatchObject({ text: "No calls yet", tone: "amber" });
    expect(q.forwarding.text).toBe("Not verified");
    expect(q.minutes.text).toBe("0 min");
  });

  it("is empty for no clients", async () => {
    expect((await getClientHealthMap([], NOW)).size).toBe(0);
  });
});
