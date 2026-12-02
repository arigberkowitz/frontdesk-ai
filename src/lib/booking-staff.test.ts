import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Staff mode with several people on ONE Google calendar. Google's free/busy
 * merges overlapping events into a single block, so a second caller used to be
 * turned away while another person was free. The calendar's own events are now
 * counted against the number of people.
 */
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/env", () => ({ env: { APP_URL: "https://app.test" }, integrations: { google: () => true, microsoft: () => false, calcom: () => false } }));
vi.mock("@/lib/crypto", () => ({ decryptSecret: (s: string) => s, encryptSecret: (s: string) => s }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Span = { start: string; end: string; allDay?: boolean };
const events = vi.fn(async (..._a: unknown[]): Promise<Span[]> => []);
const merged = vi.fn(async (..._a: unknown[]): Promise<Array<{ start: string; end: string }>> => []);
const raw = vi.fn(async (..._a: unknown[]) => ({}) as Record<string, { busy: Span[]; error: string | null }>);
vi.mock("@/lib/google-calendar", async (orig) => ({
  ...(await orig<typeof import("@/lib/google-calendar")>()),
  getAccessToken: async () => "tok",
  listEventSpans: (...a: unknown[]) => events(...a),
  freeBusyMany: (...a: unknown[]) => merged(...a),
  freeBusyRaw: (...a: unknown[]) => raw(...a),
}));

const { getBookingProviderForClient, calendarSlotIsFree } = await import("@/lib/booking");

const CLIENT = { id: "c1", calendarProvider: "google", calendarSecret: "refresh", calendarId: "team@x.test", calendarBusyIds: [] as string[] };
const START = new Date("2031-03-04T20:00:00Z");
const END = new Date("2031-03-04T21:00:00Z");
const ev = (s: string, e: string, allDay = false) => ({ start: `2031-03-04T${s}:00Z`, end: `2031-03-04T${e}:00Z`, allDay });

beforeEach(() => {
  events.mockReset().mockResolvedValue([]);
  merged.mockReset().mockResolvedValue([]);
  raw.mockReset().mockResolvedValue({});
});

describe("several staff on one Google calendar", () => {
  it("a second caller is NOT turned away while another person is free", async () => {
    events.mockResolvedValue([ev("20:00", "21:00")]); // one of two people is booked
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 2 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(true);
    expect(merged).not.toHaveBeenCalled(); // free/busy would have said "busy"
  });

  it("turns the caller away only when everyone is booked", async () => {
    events.mockResolvedValue([ev("20:00", "21:00"), ev("20:30", "21:30")]);
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 2 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
  });

  it("an all-day event (leave, closure) takes everyone", async () => {
    events.mockResolvedValue([ev("00:00", "23:59", true)]);
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 3 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
  });

  it("the owner's extra 'counts as busy' calendars still block outright", async () => {
    events.mockResolvedValue([]);
    raw.mockResolvedValue({ "personal@x.test": { busy: [ev("20:15", "20:45")], error: null } });
    const provider = getBookingProviderForClient({ ...CLIENT, calendarBusyIds: ["personal@x.test"] }, { staffCapacity: 2 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
    expect(raw).toHaveBeenCalledWith("tok", ["personal@x.test"], START.toISOString(), END.toISOString());
  });

  it("without staff mode, one overlapping event still blocks (free/busy, as before)", async () => {
    merged.mockResolvedValue([ev("20:00", "21:00")]);
    const provider = getBookingProviderForClient(CLIENT);
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
    expect(events).not.toHaveBeenCalled();
  });

  it("a team of one behaves like a solo business", async () => {
    merged.mockResolvedValue([ev("20:00", "21:00")]);
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 1 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
  });

  it("if Google refuses the events list, it falls back to the stricter free/busy view", async () => {
    events.mockRejectedValue(new Error("Google events list failed: 403"));
    merged.mockResolvedValue([ev("20:00", "21:00")]);
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 2 });
    expect(await calendarSlotIsFree(provider, START, END)).toBe(false);
  });

  it("availability offers a slot when only one of two people is booked", async () => {
    events.mockResolvedValue([ev("17:00", "18:00")]);
    const provider = getBookingProviderForClient(CLIENT, { staffCapacity: 2 });
    const slots = await provider.getAvailability({
      durationMin: 60,
      rangeStart: "2031-03-04T13:00:00Z",
      rangeEnd: "2031-03-04T23:00:00Z",
      timezone: "UTC",
      businessHours: [{ dayOfWeek: 2, isClosed: false, openTime: "14:00", closeTime: "20:00" }],
      limit: 50,
    });
    expect(slots.map((s) => s.startAt)).toContain("2031-03-04T17:00:00.000Z");
  });
});
