import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ captureCheckIn: vi.fn(), captureException: vi.fn(), flush: vi.fn() }));
vi.mock("@/lib/cron-auth", () => ({ authorizeCron: () => null }));

const {
  runRetention,
  runWaitlistHousekeeping,
  runTrialLapse,
  runTrialHold,
  runTrialReminders,
  sweepClosedAccountNumbers,
  liveReleaseDeps,
  runTrialMinuteCapSweep,
  purgeExpiredRateLimits,
} = vi.hoisted(() => ({
  runRetention: vi.fn(),
  runWaitlistHousekeeping: vi.fn(),
  runTrialLapse: vi.fn(),
  runTrialHold: vi.fn(),
  runTrialReminders: vi.fn(),
  sweepClosedAccountNumbers: vi.fn(),
  liveReleaseDeps: vi.fn(),
  runTrialMinuteCapSweep: vi.fn(),
  purgeExpiredRateLimits: vi.fn(),
}));
vi.mock("@/lib/retention", () => ({ runRetention }));
vi.mock("@/lib/agents/waitlist-housekeeping", () => ({ runWaitlistHousekeeping }));
vi.mock("@/lib/trial-lapse", () => ({ runTrialLapse, runTrialHold }));
vi.mock("@/lib/lifecycle", () => ({ runTrialReminders }));
vi.mock("@/lib/account-close-numbers", () => ({ sweepClosedAccountNumbers, liveReleaseDeps }));
vi.mock("@/lib/trial-minute-cap", () => ({ runTrialMinuteCapSweep }));
vi.mock("@/lib/rate-limit-shared", () => ({ purgeExpiredRateLimits }));

import { GET } from "./route";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  runRetention.mockReset().mockResolvedValue({ clientsPurged: 2, webhookPayloadsCleared: 5, callRawPayloadsCleared: 4 });
  runWaitlistHousekeeping.mockReset().mockResolvedValue({ expired: 1, requeued: 1 });
  runTrialLapse.mockReset().mockResolvedValue({ released: 1, failed: 0 });
  runTrialHold.mockReset().mockResolvedValue({ held: 2, failed: 0 });
  runTrialReminders.mockReset().mockResolvedValue({ sent: 3, failed: 0 });
  liveReleaseDeps.mockReset().mockResolvedValue({});
  sweepClosedAccountNumbers.mockReset().mockResolvedValue({ released: 1, failed: 0 });
  runTrialMinuteCapSweep.mockReset().mockResolvedValue({ capped: 1, failed: 0 });
  purgeExpiredRateLimits.mockReset().mockResolvedValue(7);
});

const call = () => GET(new Request("https://x.test/api/cron/retention"));

describe("retention cron", () => {
  it("runs everything and reports it when all is well", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      clientsPurged: 2,
      trialNumbersReleased: 1,
      trialHeldMessagesOnly: 2,
      trialRemindersSent: 3,
      callRawPayloadsCleared: 4,
      closedAccountNumbersReleased: 1,
      trialMinuteCapped: 1,
      rateLimitBucketsPurged: 7,
    });
  });

  // The bug: one exception in the cleanup skipped that day's trial jobs.
  it("a failing cleanup step never skips the trial release, hold or reminders", async () => {
    runRetention.mockRejectedValue(new Error("purge blew up"));
    runWaitlistHousekeeping.mockRejectedValue(new Error("waitlist blew up"));
    const res = await call();
    expect(runTrialLapse).toHaveBeenCalledTimes(1);
    expect(runTrialHold).toHaveBeenCalledTimes(1);
    expect(runTrialReminders).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(res.status).toBe(500); // so the cron monitor and Sentry see it
    expect(body).toMatchObject({
      ok: false,
      failedSteps: ["purge", "waitlist"],
      trialNumbersReleased: 1,
      trialHeldMessagesOnly: 2,
      trialRemindersSent: 3,
    });
  });

  it("a failing trial step doesn't stop the ones after it", async () => {
    runTrialLapse.mockRejectedValue(new Error("retell down"));
    const res = await call();
    expect(runTrialHold).toHaveBeenCalledTimes(1);
    expect(runTrialReminders).toHaveBeenCalledTimes(1);
    expect((await res.json()).failedSteps).toEqual(["lapsed"]);
  });

  it("keeps the order: release before hold", async () => {
    const order: string[] = [];
    runTrialLapse.mockImplementation(async () => (order.push("lapse"), { released: 0, failed: 0 }));
    runTrialHold.mockImplementation(async () => (order.push("hold"), { held: 0, failed: 0 }));
    await call();
    expect(order).toEqual(["lapse", "hold"]);
  });
});
