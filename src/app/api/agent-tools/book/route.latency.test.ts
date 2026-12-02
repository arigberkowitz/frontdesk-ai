import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Dead air after "let me book that": the booking is saved and the reply goes
 * back to Retell immediately; the owner's alert texts/emails happen after it.
 * Also: several staff on one calendar are told to the provider as a capacity.
 */

const CLIENT = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Acme",
  timezone: "America/New_York",
  businessHours: [],
  staffModeEnabled: false,
  services: [{ id: "svc-1", name: "Cleaning", durationMin: 60, isActive: true, virtualOk: false }],
};

const afterCallbacks: Array<() => unknown> = [];
vi.mock("next/server", () => ({ after: (fn: () => unknown) => void afterCallbacks.push(fn) }));

let notifyImpl: () => Promise<void> = async () => {};
const notifyOwnerBooking = vi.fn(() => notifyImpl());
const providerFactory = vi.fn((..._a: unknown[]) => ({
  name: "google-calendar",
  isConfigured: () => true,
  busyBetween: async () => [],
  createBooking: async (i: { startAt: string; durationMin: number }) => ({
    externalBookingId: "evt-1",
    startAt: i.startAt,
    endAt: i.startAt,
    meetingUrl: null,
  }),
  cancelBooking: async () => {},
}));
const logged = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: logged.error } }));
vi.mock("@/lib/agent-tools-auth", () => ({
  authorizeAgentTool: async () => ({
    ok: true,
    client: CLIENT,
    channel: "voice",
    retellCallId: null,
    args: { datetime: "2031-03-04T15:00:00", service: "Cleaning", name: "Pat", phone: "415-555-0100" },
  }),
}));
vi.mock("@/lib/data/calls", () => ({ getCallByRetellId: async () => null }));
vi.mock("@/lib/data/appointments", () => ({
  hasOverlappingAppointment: async () => false,
  reserveAppointment: async (_c: string, v: Record<string, unknown>) => ({ id: "appt-1", status: "booked", ...v }),
}));
vi.mock("@/lib/data/providers", () => ({
  findFreeProvider: async () => ({ id: "p1", name: "Sam" }),
  listProviders: async () => [
    { id: "p1", isActive: true },
    { id: "p2", isActive: true },
    { id: "p3", isActive: false },
  ],
}));
vi.mock("@/lib/data/availability-blocks", () => ({ listActiveBlocks: async () => [] }));
vi.mock("@/lib/booking", async (orig) => ({
  ...(await orig<typeof import("@/lib/booking")>()),
  getBookingProviderForClient: (...a: unknown[]) => providerFactory(...a),
}));
vi.mock("@/lib/notify", () => ({
  notifyOwnerBooking: () => notifyOwnerBooking(),
  notifyOwnerCancellation: vi.fn(async () => {}),
  notifyOwnerVideoLinkFailed: vi.fn(async () => {}),
}));
vi.mock("@/lib/appointment-texts", () => ({ sendBookingConfirmation: vi.fn() }));
vi.mock("@/lib/data/sms-consents", () => ({ recordSmsConsent: vi.fn() }));
vi.mock("@/lib/data/chat-limits", () => ({ allowChatSms: async () => true }));
vi.mock("@/lib/webhooks-emit", () => ({ emitWebhook: vi.fn() }));
vi.mock("@/lib/deposit-request", () => ({ requestDeposit: vi.fn() }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/env", () => ({ env: { APP_URL: "https://app.test" }, integrations: { google: () => true, microsoft: () => true, calcom: () => false } }));

const { POST } = await import("./route");
const call = async () =>
  (await POST(new Request("https://app.test/api/agent-tools/book", { method: "POST" }))).json();

beforeEach(() => {
  afterCallbacks.length = 0;
  notifyOwnerBooking.mockClear();
  providerFactory.mockClear();
  logged.error.mockClear();
  notifyImpl = async () => {};
  CLIENT.staffModeEnabled = false;
});

describe("the reply doesn't wait for the owner's alert", () => {
  it("returns 'booked' even when the alert never finishes", async () => {
    notifyImpl = () => new Promise<void>(() => {}); // Twilio / mail API hangs
    const body = await Promise.race([
      call(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("booking waited for the alert")), 500)),
    ]);
    expect((body as { success: boolean }).success).toBe(true);
    // Scheduled for after the response, not run inline.
    expect(notifyOwnerBooking).not.toHaveBeenCalled();
    void afterCallbacks.map((f) => f());
    expect(notifyOwnerBooking).toHaveBeenCalledTimes(1);
  });

  it("a failing alert is logged, never thrown", async () => {
    notifyImpl = async () => {
      throw new Error("twilio down");
    };
    expect((await call()).success).toBe(true);
    await Promise.all(afterCallbacks.map((f) => Promise.resolve(f()).catch(() => {})));
    expect(logged.error).toHaveBeenCalledWith(
      "agent-tools.book.owner_alert_failed",
      expect.objectContaining({ error: "twilio down" }),
    );
  });
});

describe("staff sharing one calendar", () => {
  it("tells the calendar how many active people there are (inactive ones don't count)", async () => {
    CLIENT.staffModeEnabled = true;
    expect((await call()).success).toBe(true);
    expect(providerFactory).toHaveBeenCalledWith(CLIENT, { staffCapacity: 2 });
  });

  it("a solo business passes no staff capacity", async () => {
    await call();
    expect(providerFactory).toHaveBeenCalledWith(CLIENT, { staffCapacity: undefined });
  });
});
