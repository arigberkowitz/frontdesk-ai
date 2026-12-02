import { beforeEach, describe, expect, it, vi } from "vitest";
import { CalendarAuthRevokedError } from "@/lib/calendar-auth";

type Mail = { to: string; subject: string; html?: string; text?: string };
type Sms = { to: string; body: string };
type ClientRow = {
  id: string;
  name: string;
  setupFlags: { calendarNeedsReconnectAt?: string | null };
  smsAlertsEnabled: boolean;
};

const sendSms = vi.fn<(msg: Sms) => Promise<{ ok: boolean; skipped: boolean; id: string }>>();
const sendEmail = vi.fn<(msg: Mail) => Promise<{ ok: boolean; skipped: boolean; id: string }>>();
const insertValues = vi.fn(async (..._a: unknown[]) => {});
const returning = vi.fn(async (..._a: unknown[]) => [{ id: "c1" }]);
const where = vi.fn((..._a: unknown[]) => ({ returning }));
const set = vi.fn((..._a: unknown[]) => ({ where }));
const update = vi.fn((..._a: unknown[]) => ({ set }));
const client: ClientRow = {
  id: "c1",
  name: "Bright Smile",
  setupFlags: {},
  smsAlertsEnabled: true,
};
const findFirst = vi.fn(async (..._a: unknown[]): Promise<ClientRow> => client);

vi.mock("@/db", () => ({
  db: {
    query: { clients: { findFirst: (...a: unknown[]) => findFirst(...a) } },
    update: (...a: unknown[]) => update(...a),
    insert: () => ({ values: (...a: unknown[]) => insertValues(...a) }),
  },
}));
vi.mock("@/lib/env", () => ({
  env: { APP_URL: "https://app.test", SUPPORT_EMAIL: "ari@test" },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/operator/suspension", () => ({ isSuspended: () => false }));
vi.mock("@/lib/notifier", () => ({
  notifier: { sendSms: (msg: Sms) => sendSms(msg), sendEmail: (msg: Mail) => sendEmail(msg) },
}));
vi.mock("@/lib/data/alert-contacts", () => ({
  getAlertRecipients: async () => ({ emails: ["owner@biz.test"], phones: ["+15551212"] }),
}));

const { reportCalendarAuthFailure } = await import("./calendar-disconnect");

beforeEach(() => {
  findFirst.mockReset();
  returning.mockReset();
  insertValues.mockReset();
  sendSms.mockReset();
  sendEmail.mockReset();
  sendSms.mockResolvedValue({ ok: true, skipped: false, id: "SM1" });
  sendEmail.mockResolvedValue({ ok: true, skipped: false, id: "em1" });
  findFirst.mockResolvedValue({ ...client, setupFlags: {} });
  returning.mockResolvedValue([{ id: "c1" }]);
});

describe("reportCalendarAuthFailure", () => {
  it("marks the connection and emails the owner and operator once on invalid_grant", async () => {
    const err = new CalendarAuthRevokedError("google", 400, "invalid_grant");
    const first = await reportCalendarAuthFailure("c1", err, "google");
    expect(first).toEqual({ notified: true });
    expect(sendEmail).toHaveBeenCalled();
    const mails = sendEmail.mock.calls.map((c) => c[0]);
    expect(mails.find((m) => m.to === "owner@biz.test")?.subject).toMatch(/Reconnect Google Calendar/);
    expect(mails.find((m) => m.to === "ari@test")?.subject).toMatch(/Calendar disconnected/);
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0][0].body).toMatch(/expired/);
  });

  it("does not spam when the reconnect flag is already set", async () => {
    findFirst.mockResolvedValueOnce({
      ...client,
      setupFlags: { calendarNeedsReconnectAt: "2026-12-01T12:00:00.000Z" },
    });
    const err = new CalendarAuthRevokedError("google", 400, "invalid_grant");
    const second = await reportCalendarAuthFailure("c1", err, "google");
    expect(second).toEqual({ notified: false });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("ignores non-revoked calendar errors", async () => {
    const result = await reportCalendarAuthFailure("c1", new Error("Google freeBusy failed: 500"), "google");
    expect(result).toEqual({ notified: false });
    expect(findFirst).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("stays silent if another request already claimed the flag", async () => {
    returning.mockResolvedValueOnce([]);
    const err = new CalendarAuthRevokedError("microsoft", 400, "invalid_grant");
    const result = await reportCalendarAuthFailure("c1", err, "microsoft");
    expect(result).toEqual({ notified: false });
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
