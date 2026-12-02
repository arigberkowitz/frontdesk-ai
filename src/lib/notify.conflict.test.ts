import { beforeEach, describe, expect, it, vi } from "vitest";

/** A law office's booking alert carries the other party the caller named, for the conflict check. */

const sendEmail = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
const sendSms = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
vi.mock("@/db", () => ({ db: { insert: () => ({ values: async () => undefined }) } }));
vi.mock("./notifier", () => ({ notifier: { sendEmail, sendSms } }));
vi.mock("./data/alert-contacts", () => ({
  getAlertRecipients: async () => ({ emails: ["owner@firm.test"], phones: ["+14155550199"] }),
}));
vi.mock("./env", () => ({ env: { APP_URL: "https://app.test" } }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./push", () => ({ pushToClient: vi.fn() }));

const { notifyOwnerBooking } = await import("./notify");
const client = { id: "c1", name: "Diaz Law", timezone: "America/New_York", smsAlertsEnabled: true } as never;
const appt = {
  id: "a1",
  customerName: "Pat Lee",
  customerPhone: "+14155550100",
  serviceAddress: null,
  meetingUrl: null,
  startAt: new Date("2031-03-04T20:00:00Z"),
} as never;

beforeEach(() => {
  sendEmail.mockClear();
  sendSms.mockClear();
});

describe("notifyOwnerBooking conflict check", () => {
  it("puts the other party in the text and the email", async () => {
    await notifyOwnerBooking(client, appt, { conflictCheck: "Acme Corp" });
    expect((sendSms.mock.calls[0]![0] as { body: string }).body).toContain("Conflict check: Acme Corp");
    const mail = sendEmail.mock.calls[0]![0] as { html: string; text: string };
    expect(mail.html).toContain("Conflict check (other party): Acme Corp");
    expect(mail.text).toContain("Conflict check (other party): Acme Corp");
  });

  it("escapes it in the email", async () => {
    await notifyOwnerBooking(client, appt, { conflictCheck: "<script>x</script>" });
    expect((sendEmail.mock.calls[0]![0] as { html: string }).html).not.toContain("<script>");
  });

  it("says nothing about it when there isn't one (every other business, unchanged)", async () => {
    await notifyOwnerBooking(client, appt);
    expect((sendSms.mock.calls[0]![0] as { body: string }).body).not.toMatch(/Conflict/);
    expect((sendEmail.mock.calls[0]![0] as { html: string }).html).not.toMatch(/Conflict/);
  });
});
