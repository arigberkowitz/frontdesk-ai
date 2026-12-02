import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeWorld } from "@/lib/operator/test-helpers";

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { releaseAccountNumbers, numbersLine, sweepClosedAccountNumbers, closedAccountsHoldingNumbers } = await import(
  "./account-close-numbers"
);

const NOW = new Date("2026-12-02T15:00:00.000Z");
const HOUR = 3_600_000;

describe("closing an account gives its numbers back", () => {
  it("releases the Retell number and the Twilio texting number, clears our pointers, and holds auto-buy", async () => {
    const w = makeWorld({}, { tollfree: true });
    const r = await releaseAccountNumbers(w.deps, "c1");
    expect(r.ok).toBe(true);
    expect(w.providers.retellReleaseNumber).toHaveBeenCalledWith("+12272382281");
    expect(w.providers.twilioReleaseNumber).toHaveBeenCalledWith("PN1");
    expect(w.state.client.retellPhoneNumber).toBeNull();
    expect(w.state.tf).toBeNull();
    // A late Stripe/Retell webhook must not buy a replacement for a closed account.
    expect(w.state.client.setupFlags?.operatorNumberHoldAt).toBeTruthy();
    // It never touches billing or the agent: closing handles those separately.
    expect(w.providers.stripeCancel).not.toHaveBeenCalled();
    expect(numbersLine(r)).toContain("+12272382281");
  });

  it("reports a vendor failure (and keeps the pointer so it is retried, never orphaned)", async () => {
    const w = makeWorld();
    w.providers.retellReleaseNumber.mockRejectedValueOnce(new Error("retell 503"));
    const r = await releaseAccountNumbers(w.deps, "c1");
    expect(r.ok).toBe(false);
    expect(r.failed.join(" ")).toMatch(/retell 503/);
    expect(w.state.client.retellPhoneNumber).toBe("+12272382281");
    expect(numbersLine(r)).toMatch(/^FAILED/);
    expect((await releaseAccountNumbers(w.deps, "c1")).ok).toBe(true);
  });

  it("an account with no numbers is a clean no-op", async () => {
    const w = makeWorld({ retellPhoneNumber: null });
    const r = await releaseAccountNumbers(w.deps, "c1");
    expect(r.ok).toBe(true);
    expect(w.providers.retellReleaseNumber).not.toHaveBeenCalled();
    expect(numbersLine(r)).toBe("no numbers on file");
  });
});

describe("daily sweep of closed accounts", () => {
  beforeEach(async () => {
    await db.delete(schema.clientTollfree);
    await db.delete(schema.clients);
  });

  async function client(extra: Partial<typeof schema.clients.$inferInsert>) {
    const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
    const [c] = await db
      .insert(schema.clients)
      .values({ orgId: org!.id, name: "Biz", status: "paused", retellPhoneNumber: "+14155550100", ...extra })
      .returning();
    return c!;
  }

  it("finds closed accounts that still hold a number — and only those", async () => {
    const closed = await client({ deletedAt: new Date(NOW.getTime() - 48 * HOUR) });
    await client({}); // open account: its number is its business
    await client({ deletedAt: new Date(NOW.getTime() - 48 * HOUR), retellPhoneNumber: null }); // closed, nothing held
    await client({ deletedAt: new Date(NOW.getTime() - 10 * 60_000) }); // closing right now: not raced
    expect(await closedAccountsHoldingNumbers(NOW, 20)).toEqual([closed.id]);
  });

  it("also finds a closed account that only has a Twilio texting number", async () => {
    const c = await client({ deletedAt: new Date(NOW.getTime() - 48 * HOUR), retellPhoneNumber: null });
    await db.insert(schema.clientTollfree).values({ clientId: c.id, phoneNumber: "+18885551234", phoneNumberSid: "PN9" });
    expect(await closedAccountsHoldingNumbers(NOW, 20)).toEqual([c.id]);
  });

  it("releases each one and counts failures separately", async () => {
    await client({ deletedAt: new Date(NOW.getTime() - 48 * HOUR) });
    const w = makeWorld();
    expect(await sweepClosedAccountNumbers(w.deps, NOW)).toEqual({ released: 1, failed: 0 });
    expect(w.providers.retellReleaseNumber).toHaveBeenCalledTimes(1);

    const w2 = makeWorld();
    w2.providers.retellReleaseNumber.mockRejectedValueOnce(new Error("retell 503"));
    expect(await sweepClosedAccountNumbers(w2.deps, NOW)).toEqual({ released: 0, failed: 1 });
  });
});
