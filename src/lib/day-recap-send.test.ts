import { beforeEach, describe, expect, it, vi } from "vitest";

/** The evening cron: who gets the recap, when, and that a day never double-sends. */

const clientsRows: Record<string, unknown>[] = [];
vi.mock("@/db", () => ({ db: { query: { clients: { findMany: vi.fn(async () => clientsRows) } } } }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const envMock = { APP_URL: "https://app.test", SMS_ENABLED: true };
vi.mock("@/lib/env", () => ({ env: envMock }));
const sendSms = vi.fn(
  async (_m: { to: string; body: string; idempotencyKey?: string }) =>
    ({ ok: true }) as { ok: boolean; skipped?: boolean; error?: string },
);
vi.mock("@/lib/notifier", () => ({ notifier: { sendSms } }));
vi.mock("@/lib/data/alert-contacts", () => ({
  getAlertRecipients: vi.fn(async (c: { escalationNumber: string | null }) => ({
    emails: [],
    phones: c.escalationNumber ? [c.escalationNumber] : [],
  })),
}));
const optedOut = new Set<string>();
vi.mock("@/lib/data/sms-optouts", () => ({ isOptedOut: vi.fn(async (p: string) => optedOut.has(p)) }));
const prefs = { current: null as null | { quietStartHour: number; quietEndHour: number } };
vi.mock("@/lib/data/texting-prefs", () => ({ getTextingPrefs: vi.fn(async () => prefs.current) }));
const factsFor = new Map<string, unknown>();
const claimed = new Set<string>();
const finish = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("@/lib/data/day-recap", () => ({
  getDayRecapFacts: vi.fn(async (c: { id: string }) => (factsFor.has(c.id) ? factsFor.get(c.id) : null)),
  claimDayRecap: vi.fn(async (id: string, day: string) => {
    const k = `${id}:${day}`;
    if (claimed.has(k)) return null;
    claimed.add(k);
    return `claim-${k}`;
  }),
  finishDayRecap: (...a: unknown[]) => finish(...a),
}));

const { sendDayRecapTexts } = await import("./day-recap-send");

const NOW = new Date("2026-12-03T00:30:00Z"); // 7:30pm EST, 4:30pm PST
const news = {
  calls: 6,
  booked: 2,
  bookedValueCents: 24_000,
  unpricedBookings: 0,
  callbackCount: 1,
  callbacks: [{ leadId: "L1", name: "Sam", phone: "+14155550100", reason: "Leak", urgent: false, createdAt: new Date() }],
};
const quiet = { calls: 0, booked: 0, bookedValueCents: null, unpricedBookings: 0, callbackCount: 0, callbacks: [] };
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Biz ${id}`,
  status: "live",
  timezone: "America/New_York",
  escalationNumber: `+1415555${String(1000 + id.charCodeAt(0) * 7 + id.length).slice(-4)}`,
  smsAlertsEnabled: true,
  setupFlags: { dayRecapText: true },
  ...over,
});

beforeEach(() => {
  clientsRows.length = 0;
  claimed.clear();
  factsFor.clear();
  optedOut.clear();
  prefs.current = null;
  envMock.SMS_ENABLED = true;
  sendSms.mockClear();
  finish.mockClear();
});

describe("sendDayRecapTexts", () => {
  it("texts opted-in businesses whose evening it is, once per local day", async () => {
    clientsRows.push(row("a"), row("off", { setupFlags: {} }), row("west", { timezone: "America/Los_Angeles" }));
    factsFor.set("a", news);
    factsFor.set("west", news);
    const r = await sendDayRecapTexts(NOW);
    expect(r).toMatchObject({ clients: 3, sent: 1, optedOut: 1, notDue: 1, failed: 0 });
    expect(sendSms).toHaveBeenCalledTimes(1);
    const sms = sendSms.mock.calls[0][0];
    expect(sms.body).toContain("Today at Biz a: 6 calls, 2 booked ($240), 1 needs a call back.");
    expect(sms.body).toContain("https://app.test/portal/leads");
    expect(sms.idempotencyKey).toMatch(/^day_recap:a:2026-12-02:\d+$/);
    expect(finish).toHaveBeenCalledWith("claim-a:2026-12-02", expect.objectContaining({ status: "sent" }));

    const again = await sendDayRecapTexts(new Date("2026-12-03T00:50:00Z"));
    expect(again).toMatchObject({ sent: 0, alreadySent: 1 });
    expect(sendSms).toHaveBeenCalledTimes(1);
  });

  it("a quiet day (or a failed lookup) sends nothing and claims nothing", async () => {
    clientsRows.push(row("a"), row("b"));
    factsFor.set("a", quiet);
    // b: lookup failed -> getDayRecapFacts returns null
    const r = await sendDayRecapTexts(NOW);
    expect(r).toMatchObject({ sent: 0, nothingToSend: 2 });
    expect(sendSms).not.toHaveBeenCalled();
    expect(claimed.size).toBe(0);
  });

  it("holds everything while texting is pending carrier approval", async () => {
    envMock.SMS_ENABLED = false;
    clientsRows.push(row("a"));
    factsFor.set("a", news);
    expect(await sendDayRecapTexts(NOW)).toMatchObject({ smsPending: 1, sent: 0 });
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("respects text alerts off, STOP, and the owner's quiet hours", async () => {
    clientsRows.push(row("a", { smsAlertsEnabled: false }), row("b"));
    optedOut.add(row("b").escalationNumber);
    factsFor.set("a", news);
    factsFor.set("b", news);
    expect(await sendDayRecapTexts(NOW)).toMatchObject({ noRecipient: 2, sent: 0 });

    optedOut.clear();
    clientsRows.length = 0;
    clientsRows.push(row("c"));
    factsFor.set("c", news);
    prefs.current = { quietStartHour: 19, quietEndHour: 9 }; // 7:30pm local is quiet
    expect(await sendDayRecapTexts(NOW)).toMatchObject({ notDue: 1, sent: 0 });
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("a carrier-side duplicate suppression is not a failure and the day isn't re-sent", async () => {
    clientsRows.push(row("a"));
    factsFor.set("a", news);
    sendSms.mockResolvedValueOnce({ ok: false, skipped: true, error: "Already sent by another run" });
    const r = await sendDayRecapTexts(NOW);
    expect(r).toMatchObject({ failed: 0, skipped: 1, sent: 0 });
  });

  it("a send that throws releases the day so a later slot retries", async () => {
    clientsRows.push(row("a"));
    factsFor.set("a", news);
    sendSms.mockRejectedValueOnce(new Error("twilio down"));
    const r = await sendDayRecapTexts(NOW);
    expect(r.failed).toBe(1);
    expect(finish).toHaveBeenCalledWith("claim-a:2026-12-02", expect.objectContaining({ status: "failed" }));
  });
});
