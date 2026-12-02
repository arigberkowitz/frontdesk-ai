import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  sendSms: vi.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({ ok: true, id: "SM1" })),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { SMS_ENABLED: true } }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/notifier", () => ({ notifier: { sendSms: (...a: unknown[]) => m.sendSms(...a) } }));
vi.mock("@/lib/data/texting-prefs", () => ({ getTextingPrefs: async () => null }));
vi.mock("@/lib/data/sms-optouts", () => ({ isOptedOut: async () => false }));
vi.mock("@/lib/data/customer-languages", () => ({ getCustomerLanguage: async () => "en" }));
vi.mock("@/lib/data/sms-consents", () => ({
  getConsentedPhones: async () => new Set(["14155550100", "14155550101"]),
  isConsented: () => true,
}));

import { sendRevenueTexts } from "./revenue-send";

const client = { id: "c1", name: "Acme", timezone: "America/Los_Angeles", setupFlags: {} } as never;
const NOW = new Date("2026-11-20T19:00:00Z"); // 11 AM Pacific

function history(marketing: Record<string, number> = {}) {
  return {
    lastCapped: new Map(),
    lastOfKind: new Map(),
    countOfKind: new Map(),
    sentLast24h: 0,
    marketingCount: new Map(Object.entries(marketing)),
  };
}
const rec = (phone: string) => ({ phone, body: () => "hi" });

beforeEach(() => m.sendSms.mockClear().mockResolvedValue({ ok: true, id: "SM1" }));

describe('sendRevenueTexts: "a couple a month" cap', () => {
  it("skips someone who already got 2 follow-up texts in 30 days, texts everyone else", async () => {
    const res = await sendRevenueTexts(client, {
      kind: "winback",
      purpose: "winback",
      recipients: [rec("+14155550100"), rec("+14155550101")],
      history: history({ "4155550100": 2, "4155550101": 1 }),
      spam: new Set(),
      maxSends: 10,
      now: NOW,
    });
    expect(res.sent).toBe(1);
    expect(res.skipped.monthly_cap).toBe(1);
    expect(m.sendSms).toHaveBeenCalledTimes(1);
    expect((m.sendSms.mock.calls[0][0] as { to: string }).to).toBe("+14155550101");
  });

  it("counts a text just sent in this run toward the cap", async () => {
    const h = history({ "4155550100": 1 });
    await sendRevenueTexts(client, {
      kind: "review_request",
      purpose: "review_request",
      recipients: [rec("+14155550100")],
      history: h,
      spam: new Set(),
      maxSends: 10,
      now: NOW,
    });
    expect(h.marketingCount.get("4155550100")).toBe(2);
  });

  it("does not apply to quote follow-ups (a different consent and wording)", async () => {
    const res = await sendRevenueTexts(client, {
      kind: "quote_followup",
      purpose: "quote_followup",
      recipients: [rec("+14155550100")],
      history: history({ "4155550100": 9 }),
      spam: new Set(),
      maxSends: 10,
      now: NOW,
    });
    expect(res.sent).toBe(1);
  });
});

describe("sendRevenueTexts: scheduled-job idempotency", () => {
  it("sends with a per-person, per-kind, per-local-day idempotency key", async () => {
    await sendRevenueTexts(client, {
      kind: "winback",
      purpose: "winback",
      recipients: [rec("+14155550100")],
      history: history(),
      spam: new Set(),
      maxSends: 10,
      now: NOW,
    });
    expect((m.sendSms.mock.calls[0][0] as { idempotencyKey: string }).idempotencyKey).toBe(
      "revenue:winback:c1:4155550100:2026-11-20",
    );
  });

  it("a duplicate (already claimed by another run) is skipped without stopping the run", async () => {
    m.sendSms.mockResolvedValueOnce({ ok: false, skipped: true, duplicate: true });
    const res = await sendRevenueTexts(client, {
      kind: "winback",
      purpose: "winback",
      recipients: [rec("+14155550100"), rec("+14155550101")],
      history: history(),
      spam: new Set(),
      maxSends: 10,
      now: NOW,
    });
    expect(res.providerUnavailable).toBe(false);
    expect(res.sent).toBe(1);
    expect(m.sendSms).toHaveBeenCalledTimes(2);
  });
});
