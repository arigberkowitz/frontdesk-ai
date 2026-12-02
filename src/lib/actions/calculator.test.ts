import { beforeEach, describe, expect, it, vi } from "vitest";

/** The public "email me this breakdown" form: honeypot, validation, throttles, lead saved before mail. */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const ip = { current: "203.0.113.9" };
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": ip.current }) }));
const sendEmail = vi.fn(async (_m: Record<string, unknown>) => ({ ok: true }) as { ok: boolean; skipped?: boolean; error?: string });
vi.mock("@/lib/notifier", () => ({ notifier: { sendEmail } }));
const bot = { isBot: false, message: "bot" };
vi.mock("@/lib/botid", () => ({ checkPublicBot: async () => bot }));
const waf = { limited: false };
vi.mock("@/lib/waf-rate-limit", () => ({
  WAF_RATE_LIMIT_IDS: { calculator: "public-calculator" },
  wafRateLimited: async () => waf.limited,
}));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { emailCalculatorBreakdownAction } = await import("./calculator");
const { eq } = await import("drizzle-orm");

function fd(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
let n = 0;
const form = (over: Record<string, string> = {}) =>
  fd({
    email: `visitor${++n}@shop.test`,
    missedCallsPerWeek: "10",
    avgJobValueDollars: "300",
    closeRatePct: "30",
    recoveryPct: "50",
    ...over,
  });
const leads = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "calculator.lead"));

let ipN = 0;
beforeEach(async () => {
  ip.current = `203.0.113.${++ipN}`; // each test is a different visitor
  sendEmail.mockClear();
  sendEmail.mockResolvedValue({ ok: true });
  bot.isBot = false;
  waf.limited = false;
  await db.delete(schema.auditLog);
});

describe("emailCalculatorBreakdownAction", () => {
  it("saves the lead (with server-computed numbers), emails the visitor the breakdown, and tells the owner", async () => {
    const res = await emailCalculatorBreakdownAction({}, form({ email: "Pat@Shop.test" }));
    expect(res.ok).toBe(true);
    const rows = await leads();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ clientId: null, actor: "public:calculator" });
    expect(rows[0]!.detail).toMatchObject({ email: "Pat@Shop.test", lostMonthlyCents: 390_000, lostYearlyCents: 4_680_000 });
    const visitor = sendEmail.mock.calls.find((c) => c[0].to === "Pat@Shop.test")![0];
    expect(String(visitor.text)).toContain("$3,900 a month");
    expect(String(visitor.text)).toContain("not a promise");
    expect(sendEmail.mock.calls.some((c) => c[0].to === "arigberkowitz@gmail.com")).toBe(true);
  });

  it("recomputes from raw inputs: a tampered browser total changes nothing, absurd inputs are clamped", async () => {
    await emailCalculatorBreakdownAction(
      {},
      form({ missedCallsPerWeek: "99999999", avgJobValueDollars: "1e9", closeRatePct: "500", lostMonthlyCents: "1" }),
    );
    const d = (await leads())[0]!.detail as { input: Record<string, number> };
    expect(d.input).toMatchObject({ missedCallsPerWeek: 1000, avgJobValueDollars: 100_000, closeRatePct: 100 });
  });

  it("honeypot: pretends success, saves and sends nothing", async () => {
    const res = await emailCalculatorBreakdownAction({}, form({ company: "Spam Inc" }));
    expect(res.ok).toBe(true);
    expect(await leads()).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("rejects missing or malformed emails (including header-injection attempts)", async () => {
    for (const email of ["", "nope", "a@b", "a@b.co\nBcc: x@y.z", "a b@c.de", "<x>@y.zz"]) {
      const res = await emailCalculatorBreakdownAction({}, form({ email }));
      expect(res.ok, JSON.stringify(email)).toBe(false);
      expect(res.fieldErrors?.email).toBeTruthy();
    }
    expect(await leads()).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("blocks bots and the edge rate limit before doing anything", async () => {
    bot.isBot = true;
    expect((await emailCalculatorBreakdownAction({}, form())).ok).toBe(false);
    bot.isBot = false;
    waf.limited = true;
    expect((await emailCalculatorBreakdownAction({}, form())).ok).toBe(false);
    expect(await leads()).toHaveLength(0);
  });

  it("throttles per address (a second ask the same day is a polite no-op) and per IP", async () => {
    const email = "same@shop.test";
    expect((await emailCalculatorBreakdownAction({}, form({ email }))).ok).toBe(true);
    expect((await emailCalculatorBreakdownAction({}, form({ email }))).ok).toBe(true);
    const third = await emailCalculatorBreakdownAction({}, form({ email }));
    expect(third.ok).toBe(true);
    expect(third.message).toMatch(/already sent/i);
    expect(await leads()).toHaveLength(2);

    // The IP bucket (5/hour) is shared: this file has now used 3 + earlier tests' attempts.
    let blocked = false;
    for (let i = 0; i < 6 && !blocked; i++) {
      const r = await emailCalculatorBreakdownAction({}, form());
      if (!r.ok) blocked = true;
    }
    expect(blocked).toBe(true);
  });

  it("a mail outage never loses the lead", async () => {
    sendEmail.mockResolvedValue({ ok: false, skipped: true });
    const res = await emailCalculatorBreakdownAction({}, form());
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/couldn't send/i);
    expect(await leads()).toHaveLength(1);
  });
});
