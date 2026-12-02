import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An unpaid trial can't run up an unbounded vendor bill: past TRIAL_MINUTE_CAP
 * call minutes its AI takes messages only (the billing hold), once, with the
 * owner and Ari told. Real in-process Postgres; vendors faked.
 */

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/env", () => ({
  env: { APP_URL: "https://app.test/", ALERT_EMAIL: "ari@test.dev", SUPPORT_EMAIL: "" },
  integrations: { resend: () => true },
}));
vi.mock("@/lib/lifecycle", () => ({ questionsLine: () => "Questions?", questionsLineHtml: () => "Questions?" }));
const sendEmail = vi.fn(async (_m: { to: string; subject: string; text: string }) => ({ ok: true }));
vi.mock("@/lib/notifier", () => ({ notifier: { sendEmail: (m: { to: string; subject: string; text: string }) => sendEmail(m) } }));
let syncFails = false;
const syncAgentPrompt = vi.fn(async (_o: string, _c: string) => {
  if (syncFails) throw new Error("retell 503");
  return true;
});
vi.mock("@/lib/agent-publish", () => ({ syncAgentPrompt: (o: string, c: string) => syncAgentPrompt(o, c) }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { TRIAL_MINUTE_CAP } = await import("@/config/plans");
const { enforceTrialMinuteCap, runTrialMinuteCapSweep, trialCapReached } = await import("./trial-minute-cap");
const { onBillingHold, onTrialHold } = await import("./billing-hold");

const NOW = new Date("2026-12-02T15:00:00.000Z");
const DAY = 86_400_000;

async function trial(extra: Partial<typeof schema.clients.$inferInsert> = {}) {
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const [c] = await db
    .insert(schema.clients)
    .values({
      orgId: org!.id,
      name: "Busy Barbers",
      status: "trial",
      trialEndsAt: new Date(NOW.getTime() + 10 * DAY),
      retellLlmId: "llm_1",
      retellPhoneNumber: "+14155550100",
      ownerEmail: "owner@biz.test",
      ...extra,
    })
    .returning();
  return c!;
}
async function callMinutes(clientId: string, minutes: number, extra: Partial<typeof schema.calls.$inferInsert> = {}) {
  await db.insert(schema.calls).values({
    clientId,
    startAt: new Date(NOW.getTime() - 2 * DAY),
    durationSec: minutes * 60,
    fromNumber: "+14155550111",
    ...extra,
  });
}
const get = (id: string) => db.query.clients.findFirst({ where: eq(schema.clients.id, id) });

beforeEach(async () => {
  syncFails = false;
  syncAgentPrompt.mockClear();
  sendEmail.mockClear();
  await db.delete(schema.calls);
  await db.delete(schema.subscriptions);
  await db.delete(schema.clients);
});

describe("enforceTrialMinuteCap", () => {
  it("does nothing under the allowance", async () => {
    const c = await trial();
    await callMinutes(c.id, TRIAL_MINUTE_CAP - 1);
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("under");
    expect(syncAgentPrompt).not.toHaveBeenCalled();
    expect((await get(c.id))?.setupFlags?.trialMinuteCapAt).toBeUndefined();
  });

  it("at the allowance: marks it, switches the agent to messages-only, emails the owner and Ari — once", async () => {
    const c = await trial();
    await callMinutes(c.id, 100);
    await callMinutes(c.id, 60); // 160 total
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("capped");
    expect((await get(c.id))?.setupFlags?.trialMinuteCapAt).toBe(NOW.toISOString());
    expect(syncAgentPrompt).toHaveBeenCalledWith(c.orgId, c.id);
    const to = sendEmail.mock.calls.map((m) => m[0].to).sort();
    expect(to).toEqual(["ari@test.dev", "owner@biz.test"]);
    expect(sendEmail.mock.calls.find((m) => m[0].to === "ari@test.dev")![0].subject).toMatch(/Trial capped/);
    // A second call ending afterwards is a no-op: nothing re-sent.
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("skipped");
    expect(syncAgentPrompt).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("spam and blocked callers don't count against the trial", async () => {
    const c = await trial({ setupFlags: { blockedNumbers: ["+14155559999"] } });
    await callMinutes(c.id, 100);
    await callMinutes(c.id, 80, { outcome: "spam" });
    await callMinutes(c.id, 80, { fromNumber: "+14155559999" });
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("under");
  });

  it("never caps a paying, Stripe-trialing, comped, live or deleted business", async () => {
    const paying = await trial();
    await db.insert(schema.subscriptions).values({ clientId: paying.id, plan: "starter", status: "active" });
    const stripeTrial = await trial();
    await db.insert(schema.subscriptions).values({ clientId: stripeTrial.id, plan: "starter", status: "trialing" });
    const comped = await trial({ setupFlags: { comped: true } });
    const live = await trial({ status: "live" });
    const gone = await trial({ deletedAt: new Date(NOW.getTime() - DAY) });
    for (const c of [paying, stripeTrial, comped, live, gone]) {
      await callMinutes(c.id, TRIAL_MINUTE_CAP + 50);
      expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("skipped");
    }
    expect(syncAgentPrompt).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("a failed republish takes the mark back so the next call (or the sweep) retries", async () => {
    syncFails = true;
    const c = await trial();
    await callMinutes(c.id, TRIAL_MINUTE_CAP + 10);
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("failed");
    expect((await get(c.id))?.setupFlags?.trialMinuteCapAt).toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    syncFails = false;
    expect(await enforceTrialMinuteCap(c.id, NOW)).toBe("capped");
  });
});

describe("runTrialMinuteCapSweep", () => {
  it("caps the busy trials it finds and leaves the quiet ones", async () => {
    const busy = await trial();
    await callMinutes(busy.id, TRIAL_MINUTE_CAP);
    const quiet = await trial();
    await callMinutes(quiet.id, 5);
    await trial(); // no calls at all
    expect(await runTrialMinuteCapSweep(NOW)).toEqual({ capped: 1, failed: 0 });
    expect((await get(busy.id))?.setupFlags?.trialMinuteCapAt).toBeTruthy();
    expect((await get(quiet.id))?.setupFlags?.trialMinuteCapAt).toBeUndefined();
  });
});

describe("the hold", () => {
  const facts = { status: "trial", comped: false, trialEndsAt: new Date(NOW.getTime() + 10 * DAY), subscriptionStatus: null };
  it("a capped trial is on hold even though its 14 days haven't ended", () => {
    expect(onTrialHold(facts, NOW)).toBe(false);
    expect(onTrialHold({ ...facts, minuteCapReached: true }, NOW)).toBe(true);
    expect(onBillingHold({ ...facts, minuteCapReached: true, stripeUnpaid: false }, NOW)).toBe(true);
  });
  it("paying or being comped lifts it", () => {
    expect(onTrialHold({ ...facts, minuteCapReached: true, subscriptionStatus: "active" }, NOW)).toBe(false);
    expect(onTrialHold({ ...facts, minuteCapReached: true, comped: true }, NOW)).toBe(false);
    expect(onTrialHold({ ...facts, minuteCapReached: true, status: "live" }, NOW)).toBe(false);
  });
  it("trialCapReached is >= the cap", () => {
    expect(trialCapReached(TRIAL_MINUTE_CAP - 1)).toBe(false);
    expect(trialCapReached(TRIAL_MINUTE_CAP)).toBe(true);
  });
});
