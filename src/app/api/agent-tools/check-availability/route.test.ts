import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeAvailability } from "@/lib/google-calendar";

/**
 * The production bug: "What times do you have Thursday?" at 11:50 PM PT Tue
 * returned Wednesday's slots as bare UTC (read as 4 PM). Now the requested day
 * is honoured in the business's tz, freebusy still filters, and slots carry a
 * local start + label.
 */
const HOURS = [1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, isClosed: false, openTime: "09:00", closeTime: "17:00" }));
const CLIENT = {
  id: "c1", timezone: "America/Los_Angeles", businessHours: HOURS,
  services: [{ id: "s", name: "Consult", durationMin: 30, isActive: true }],
};
let args: Record<string, unknown> = {};
// Thursday 9:00–10:00 PT is busy on Google.
const BUSY = [{ start: "2026-10-15T16:00:00Z", end: "2026-10-15T17:00:00Z" }];
const getAvailability = vi.fn(async (q: { rangeStart: string; rangeEnd: string; durationMin: number; timezone: string; businessHours: never[] }) =>
  computeAvailability({ ...q, busy: BUSY, nowMs: Date.now() }).slots,
);
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/agent-tools-auth", () => ({ authorizeAgentTool: async () => ({ ok: true, client: CLIENT, args }) }));
vi.mock("@/lib/data/availability-blocks", () => ({ listActiveBlocks: async () => [] }));
let existingAppts: Array<{ startAt: Date; endAt: Date | null; serviceId: string | null; providerId: string | null }> = [];
vi.mock("@/lib/data/appointments", () => ({ listAppointmentsInRange: async () => existingAppts }));
vi.mock("@/lib/data/providers", () => ({ listProviders: async () => [] }));
vi.mock("@/lib/booking", () => ({ getBookingProviderForClient: () => ({ isConfigured: () => true, getAvailability }) }));

const { POST } = await import("./route");
const call = async () => (await POST(new Request("https://x/api", { method: "POST" }))).json();

beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-14T06:50:00Z")); });
afterAll(() => vi.useRealTimers());

describe("check-availability honours the requested day", () => {
  it("Thursday returns Thursday's open PT slots, minus freebusy", async () => {
    args = { service: "Consult", date_range: "Thursday" };
    const body = await call();
    expect(body.status).toBe("ok");
    expect(body.timezone).toBe("America/Los_Angeles");
    // Busy 9:00–10:00, and a 15-minute gap is kept after it: first offer is 10:30.
    expect(body.available_slots[0]).toEqual({ start: "2026-10-15T10:30:00-07:00", label: "Thursday, October 15 at 10:30 AM" });
    for (const s of body.available_slots) expect(s.label).toMatch(/^Thursday, October 15 at/);
    const starts = body.available_slots.map((s: { start: string }) => s.start);
    expect(starts).not.toContain("2026-10-15T09:30:00-07:00");
    expect(starts).not.toContain("2026-10-15T10:00:00-07:00");
    // One day only: still a mix of morning and afternoon, not the first eight steps.
    expect(starts.some((t: string) => t >= "2026-10-15T12:00:00-07:00")).toBe(true);
  });
  it("no date_range keeps the next-7-days window, starting Wednesday 9 AM PT", async () => {
    args = { service: "Consult" };
    const body = await call();
    expect(body.available_slots[0]).toEqual({ start: "2026-10-14T09:00:00-07:00", label: "Wednesday, October 14 at 9:00 AM" });
  });
  it("a closed day says so without claiming the week is full", async () => {
    args = { service: "Consult", date_range: "Saturday" };
    const body = await call();
    expect(body.status).toBe("all_booked");
    expect(body.say).toMatch(/day\(s\) they asked for/);
  });
});

describe("which times the agent is offered", () => {
  it("spreads the eight offers over several days and both halves of the day", async () => {
    args = { service: "Consult" };
    const body = await call();
    expect(body.available_slots).toHaveLength(8);
    const days = new Set(body.available_slots.map((s: { start: string }) => s.start.slice(0, 10)));
    expect(days.size).toBeGreaterThanOrEqual(3);
    const hours = body.available_slots.map((s: { start: string }) => Number(s.start.slice(11, 13)));
    expect(hours.some((h: number) => h < 12)).toBe(true);
    expect(hours.some((h: number) => h >= 12)).toBe(true);
  });

  it("never offers a time that is booked in FrontDesk, and keeps a gap around it", async () => {
    // Wednesday 9:00-9:30 PT booked in our own system only (calendar shows nothing).
    existingAppts = [{ startAt: new Date("2026-10-14T16:00:00Z"), endAt: new Date("2026-10-14T16:30:00Z"), serviceId: null, providerId: null }];
    try {
      args = { service: "Consult", date_range: "Wednesday" };
      const body = await call();
      const starts = body.available_slots.map((s: { start: string }) => s.start);
      expect(starts).not.toContain("2026-10-14T09:00:00-07:00");
      // The slot right after it sits inside the 15-minute gap, so it is skipped too.
      expect(starts).not.toContain("2026-10-14T09:30:00-07:00");
      expect(starts[0]).toBe("2026-10-14T10:00:00-07:00");
    } finally {
      existingAppts = [];
    }
  });
});
