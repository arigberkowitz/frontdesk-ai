import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * send_caller_link: every gate is checked on the server, whatever the model was
 * told. The text goes to the number the caller is calling FROM, only after a
 * clear yes, never to an opted-out number, and at most once per call per link.
 */

const h = vi.hoisted(() => ({
  channel: "voice" as string,
  retellCallId: "rc_1" as string | undefined,
  fromNumber: "+14155550123" as string | undefined,
  args: {} as Record<string, unknown>,
  flags: {} as Record<string, unknown>,
  website: null as string | null,
  optedOut: false,
  prefs: { textingEnabled: true, quietStartHour: 21, quietEndHour: 8, timeZone: "America/New_York" } as null | {
    textingEnabled: boolean;
    quietStartHour: number;
    quietEndHour: number;
    timeZone: string;
  },
  smsEnabled: true,
  now: new Date("2026-12-02T17:00:00Z"), // noon New York
  sendResult: { ok: true, id: "SM1" } as Record<string, unknown>,
}));

vi.mock("@/lib/agent-tools-auth", () => ({
  authorizeAgentTool: async () => ({
    ok: true,
    client: { id: "client-1", name: "Ace Plumbing", setupFlags: h.flags, websiteUrl: h.website },
    channel: h.channel,
    args: h.args,
    retellCallId: h.retellCallId,
    call: { fromNumber: h.fromNumber },
  }),
}));
vi.mock("@/lib/env", () => ({
  env: {
    get SMS_ENABLED() {
      return h.smsEnabled;
    },
  },
}));
vi.mock("@/lib/data/calls", () => ({ getCallByRetellId: async () => ({ id: "call-db-1" }) }));
const recordSmsConsent = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock("@/lib/data/sms-consents", () => ({ recordSmsConsent: (...a: unknown[]) => recordSmsConsent(...a) }));
vi.mock("@/lib/data/sms-optouts", () => ({ isOptedOut: async () => h.optedOut }));
vi.mock("@/lib/data/texting-prefs", () => ({ getTextingPrefs: async () => h.prefs }));
const sendSms = vi.fn(async (..._a: unknown[]) => h.sendResult);
vi.mock("@/lib/notifier", () => ({ notifier: { sendSms: (...a: unknown[]) => sendSms(...a) } }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { POST } = await import("./route");
const call = async () =>
  (await (await POST(new Request("https://app.test/api/agent-tools/send-link", { method: "POST", body: "{}" }))).json()) as {
    sent: boolean;
    message: string;
  };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(h.now);
  h.channel = "voice";
  h.retellCallId = "rc_1";
  h.fromNumber = "+14155550123";
  h.args = { kind: "booking", caller_agreed: true };
  h.flags = { callerLinks: { bookingUrl: "https://acme.com/book", photoUrl: "https://acme.com/photos" } };
  h.website = "acme.com";
  h.optedOut = false;
  h.prefs = { textingEnabled: true, quietStartHour: 21, quietEndHour: 8, timeZone: "America/New_York" };
  h.smsEnabled = true;
  h.sendResult = { ok: true, id: "SM1" };
  recordSmsConsent.mockClear();
  sendSms.mockClear();
});

describe("send_caller_link", () => {
  it("texts the configured link to the number the caller is calling from, with a link-v1 receipt first", async () => {
    const res = await call();
    expect(res.sent).toBe(true);
    expect(recordSmsConsent).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "client-1", phone: "+14155550123", callId: "call-db-1", wording: "link-v1" }),
    );
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "+14155550123",
        body: expect.stringContaining("https://acme.com/book"),
        log: { clientId: "client-1", kind: "caller_link" },
        idempotencyKey: "caller_link:rc_1:booking",
      }),
    );
    expect(String((sendSms.mock.calls[0]![0] as { body: string }).body)).toMatch(/Reply STOP/);
    // The receipt is written BEFORE the text.
    expect(recordSmsConsent.mock.invocationCallOrder[0]!).toBeLessThan(sendSms.mock.invocationCallOrder[0]!);
  });

  it("can text the website link too, and records the Spanish receipt for a Spanish ask", async () => {
    h.args = { kind: "website", caller_agreed: true, language: "es" };
    expect((await call()).sent).toBe(true);
    expect(recordSmsConsent).toHaveBeenCalledWith(expect.objectContaining({ wording: "link-v1-es" }));
    expect((sendSms.mock.calls[0]![0] as { body: string }).body).toContain("https://acme.com/");
  });

  it("never texts without the caller's clear yes", async () => {
    for (const agreed of [false, undefined, "false", "yes", 1, null]) {
      h.args = { kind: "booking", caller_agreed: agreed };
      const res = await call();
      expect(res.sent).toBe(false);
      expect(res.message).toMatch(/hasn't said yes/);
    }
    expect(sendSms).not.toHaveBeenCalled();
    expect(recordSmsConsent).not.toHaveBeenCalled();
  });

  it("never texts a number the model supplies: only the signed caller ID", async () => {
    h.args = { kind: "booking", caller_agreed: true, phone: "+19998887777", to: "+19998887777" };
    await call();
    expect((sendSms.mock.calls[0]![0] as { to: string }).to).toBe("+14155550123");
  });

  it("no caller ID (withheld / anonymous): no text", async () => {
    for (const from of [undefined, "anonymous", "", "unknown"]) {
      h.fromNumber = from;
      const res = await call();
      expect(res.sent).toBe(false);
      expect(res.message).toMatch(/can't see the number/);
    }
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("only links the owner configured: nothing else, and no URL from the model", async () => {
    h.args = { kind: "intake", caller_agreed: true, url: "https://evil.example.com" };
    expect((await call()).sent).toBe(false);
    h.args = { kind: "https://evil.example.com", caller_agreed: true };
    expect((await call()).sent).toBe(false);
    h.flags = {};
    h.website = null;
    h.args = { kind: "booking", caller_agreed: true };
    expect((await call()).sent).toBe(false);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("never to an opted-out number, and without saying why", async () => {
    h.optedOut = true;
    const res = await call();
    expect(res.sent).toBe(false);
    expect(res.message).toMatch(/Don't mention why/);
    expect(sendSms).not.toHaveBeenCalled();
    expect(recordSmsConsent).not.toHaveBeenCalled();
  });

  it("respects the business's texting switch, quiet hours and the platform switch", async () => {
    h.prefs = { ...h.prefs!, textingEnabled: false };
    expect((await call()).sent).toBe(false);

    h.prefs = { textingEnabled: true, quietStartHour: 21, quietEndHour: 8, timeZone: "America/New_York" };
    vi.setSystemTime(new Date("2026-12-03T03:30:00Z")); // 10:30 PM New York
    expect((await call()).sent).toBe(false);

    vi.setSystemTime(h.now);
    h.smsEnabled = false;
    expect((await call()).sent).toBe(false);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("phone calls only", async () => {
    for (const channel of ["web_chat", "sms"]) {
      h.channel = channel;
      expect((await call()).sent).toBe(false);
    }
    h.channel = "voice";
    h.retellCallId = undefined;
    expect((await call()).sent).toBe(false);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("one text per call per link: a repeat reports it as already sent", async () => {
    h.sendResult = { ok: false, skipped: true, duplicate: true };
    const res = await call();
    expect(res.sent).toBe(true);
    expect(res.message).toMatch(/already texted/);
  });

  it("a failed or queued send is reported honestly, never as sent", async () => {
    h.sendResult = { ok: false, error: "Twilio 30003" };
    expect((await call()).sent).toBe(false);
    h.sendResult = { ok: true, queued: true };
    const res = await call();
    expect(res.sent).toBe(false);
    expect(res.message).toMatch(/didn't go through/);
  });
});
