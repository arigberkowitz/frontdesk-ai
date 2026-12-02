import { beforeEach, describe, expect, it, vi } from "vitest";

/** Taking a cancelled appointment's event off the calendar, and the daily sweep behind it. */

const rowUpdates: Array<Record<string, unknown>> = [];
let sweepRows: Array<Record<string, unknown>> = [];
vi.mock("@/db", () => ({
  db: {
    update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => void rowUpdates.push(v) }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => sweepRows }) }) }),
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const getClient = vi.fn(async (_id: string) => ({ id: "c1", name: "Acme", timezone: "UTC" }) as Record<string, unknown> | null);
vi.mock("@/lib/data/clients", () => ({ getClientByIdUnsafe: (id: string) => getClient(id) }));
vi.mock("@/lib/meeting-links", () => ({ discardZoomMeeting: vi.fn(async () => {}), moveZoomMeeting: vi.fn(), planMeeting: vi.fn() }));
vi.mock("@/lib/booking", () => ({
  getBookingProviderForClient: vi.fn(),
  isOwnCalendarProvider: () => true,
}));

const { removeAppointmentEvent, sweepCancelledAppointmentEvents } = await import("@/lib/calendar-events");
const { getBookingProviderForClient } = await import("@/lib/booking");

const CLIENT = { id: "c1", name: "Acme", timezone: "UTC" };
const cancelBooking = vi.fn(async (..._a: unknown[]) => {});
const configured = (over: Record<string, unknown> = {}) => ({ name: "google-calendar", isConfigured: () => true, cancelBooking, ...over });

beforeEach(() => {
  rowUpdates.length = 0;
  cancelBooking.mockReset().mockResolvedValue(undefined);
  vi.mocked(getBookingProviderForClient).mockReset();
  getClient.mockClear();
});

describe("removeAppointmentEvent", () => {
  it("an appointment with no event has nothing to remove", async () => {
    expect(await removeAppointmentEvent(CLIENT, { id: "a1", externalBookingId: null }, "r")).toBe("none");
    expect(getBookingProviderForClient).not.toHaveBeenCalled();
  });

  it("deletes the event and clears the id", async () => {
    vi.mocked(getBookingProviderForClient).mockReturnValue(configured() as never);
    expect(await removeAppointmentEvent(CLIENT, { id: "a1", externalBookingId: "evt" }, "Cancelled")).toBe("removed");
    expect(cancelBooking).toHaveBeenCalledWith("evt", "Cancelled");
    expect(rowUpdates).toContainEqual(expect.objectContaining({ externalBookingId: null }));
  });

  for (const status of [404, 410]) {
    it(`a ${status} (event already gone) counts as removed`, async () => {
      cancelBooking.mockRejectedValue(new Error(`Graph event delete failed: ${status}`));
      vi.mocked(getBookingProviderForClient).mockReturnValue(configured() as never);
      expect(await removeAppointmentEvent(CLIENT, { id: "a1", externalBookingId: "evt" }, "r")).toBe("removed");
      expect(rowUpdates).toContainEqual(expect.objectContaining({ externalBookingId: null }));
    });
  }

  it("a real failure keeps the id (so it can be retried) and reports failed without throwing", async () => {
    cancelBooking.mockRejectedValue(new Error("Google event delete failed: 500"));
    vi.mocked(getBookingProviderForClient).mockReturnValue(configured() as never);
    expect(await removeAppointmentEvent(CLIENT, { id: "a1", externalBookingId: "evt" }, "r")).toBe("failed");
    expect(rowUpdates).toEqual([]);
  });

  it("a calendar that is no longer connected is a failure, not a silent success", async () => {
    vi.mocked(getBookingProviderForClient).mockReturnValue(configured({ isConfigured: () => false }) as never);
    expect(await removeAppointmentEvent(CLIENT, { id: "a1", externalBookingId: "evt" }, "r")).toBe("failed");
    expect(cancelBooking).not.toHaveBeenCalled();
  });
});

describe("sweepCancelledAppointmentEvents", () => {
  it("finishes the deletions that failed at cancel time", async () => {
    sweepRows = [
      { id: "a1", clientId: "c1", externalBookingId: "evt-1", zoomMeetingId: null },
      { id: "a2", clientId: "c1", externalBookingId: "evt-2", zoomMeetingId: null },
    ];
    cancelBooking.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Google event delete failed: 503"));
    vi.mocked(getBookingProviderForClient).mockReturnValue(configured() as never);
    const result = await sweepCancelledAppointmentEvents(new Date("2031-03-04T12:00:00Z"));
    expect(result).toEqual({ checked: 2, removed: 1, failed: 1 });
    expect(getClient).toHaveBeenCalledTimes(1); // client looked up once per business
  });

  it("does nothing when nothing is left behind", async () => {
    sweepRows = [];
    expect(await sweepCancelledAppointmentEvents()).toEqual({ checked: 0, removed: 0, failed: 0 });
  });
});
