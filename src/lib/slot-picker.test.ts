import { describe, expect, it } from "vitest";
import {
  appointmentBusy,
  capacityBusy,
  clearSlots,
  MIN_LEAD_MINUTES,
  spreadSlots,
  withBuffer,
} from "@/lib/slot-picker";

const TZ = "America/Los_Angeles";
const iso = (s: string) => new Date(s).toISOString();
/** A 30-minute slot starting at a Pacific wall-clock time on 2026-08-03 + `day`. */
function slot(day: number, hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  const start = Date.UTC(2026, 7, 3 + day, h + 7, m); // PDT = UTC-7
  return { startAt: new Date(start).toISOString(), endAt: new Date(start + 30 * 60_000).toISOString() };
}
const dayOf = (s: { startAt: string }) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(s.startAt));

describe("spreadSlots", () => {
  // Five open days, 9:00–16:30 every half hour: the first eight by time are all Monday.
  const all = [0, 1, 2, 3, 4].flatMap((d) =>
    Array.from({ length: 16 }, (_, i) => slot(d, `${String(9 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`)),
  );

  it("does not dump the first eight slots on the first morning", () => {
    const picked = spreadSlots(all, TZ, 8);
    expect(picked).toHaveLength(8);
    expect(new Set(picked.map(dayOf)).size).toBe(4);
  });

  it("takes a morning and an afternoon time from each day it uses", () => {
    const picked = spreadSlots(all, TZ, 8);
    for (const d of new Set(picked.map(dayOf))) {
      const hours = picked
        .filter((s) => dayOf(s) === d)
        .map((s) => Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(new Date(s.startAt))));
      expect(hours.some((h) => h < 12)).toBe(true);
      expect(hours.some((h) => h >= 12)).toBe(true);
    }
  });

  it("returns slots in chronological order", () => {
    const picked = spreadSlots([...all].reverse(), TZ, 8);
    const starts = picked.map((s) => s.startAt);
    expect(starts).toEqual([...starts].sort());
  });

  it("returns everything when there are no more than the limit", () => {
    expect(spreadSlots(all.slice(0, 3), TZ, 8)).toHaveLength(3);
  });

  it("keeps going past the first pass when days are short", () => {
    const oneDay = Array.from({ length: 16 }, (_, i) => slot(0, `${String(9 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`));
    expect(spreadSlots(oneDay, TZ, 8)).toHaveLength(8);
  });

  it("copes with a day that only has afternoons", () => {
    const picked = spreadSlots([slot(0, "13:00"), slot(0, "14:00"), slot(1, "09:00"), slot(1, "10:00"), slot(2, "09:00")], TZ, 4);
    expect(picked).toHaveLength(4);
  });
});

describe("clearSlots (lead time and gaps)", () => {
  const now = Date.parse("2026-08-03T16:00:00Z");
  const mk = (offsetMin: number) => ({
    startAt: new Date(now + offsetMin * 60_000).toISOString(),
    endAt: new Date(now + (offsetMin + 30) * 60_000).toISOString(),
  });

  it("never offers a time two minutes away", () => {
    expect(clearSlots([mk(2), mk(30)], { nowMs: now, busy: [] })).toEqual([]);
  });

  it(`offers a time ${MIN_LEAD_MINUTES} minutes out or later`, () => {
    expect(clearSlots([mk(MIN_LEAD_MINUTES - 1), mk(MIN_LEAD_MINUTES)], { nowMs: now, busy: [] })).toEqual([mk(MIN_LEAD_MINUTES)]);
  });

  it("drops a slot that sits inside the buffer after an appointment", () => {
    const busy = withBuffer([{ start: iso("2026-08-03T17:00:00Z"), end: iso("2026-08-03T17:30:00Z") }], 15);
    const right = { startAt: iso("2026-08-03T17:30:00Z"), endAt: iso("2026-08-03T18:00:00Z") };
    const later = { startAt: iso("2026-08-03T18:00:00Z"), endAt: iso("2026-08-03T18:30:00Z") };
    expect(clearSlots([right, later], { nowMs: now, busy })).toEqual([later]);
  });

  it("with no buffer, back-to-back is allowed", () => {
    const busy = withBuffer([{ start: iso("2026-08-03T17:00:00Z"), end: iso("2026-08-03T17:30:00Z") }], 0);
    const right = { startAt: iso("2026-08-03T17:30:00Z"), endAt: iso("2026-08-03T18:00:00Z") };
    expect(clearSlots([right], { nowMs: now, busy })).toEqual([right]);
  });
});

describe("capacityBusy (staff sharing one calendar)", () => {
  const a = { start: iso("2026-08-03T17:00:00Z"), end: iso("2026-08-03T18:00:00Z") };
  const b = { start: iso("2026-08-03T17:30:00Z"), end: iso("2026-08-03T18:30:00Z") };

  it("capacity 1: any event blocks (union of the spans)", () => {
    expect(capacityBusy([a, b], 1)).toEqual([{ start: a.start, end: b.end }]);
  });

  it("two people, one event: the business is not full", () => {
    expect(capacityBusy([a], 2)).toEqual([]);
  });

  it("two people, two overlapping events: full only where both overlap", () => {
    expect(capacityBusy([a, b], 2)).toEqual([{ start: b.start, end: a.end }]);
  });

  it("touching events don't overlap", () => {
    const c = { start: a.end, end: iso("2026-08-03T19:00:00Z") };
    expect(capacityBusy([a, c], 2)).toEqual([]);
  });

  it("three people need three overlapping events", () => {
    expect(capacityBusy([a, b], 3)).toEqual([]);
    const c = { start: iso("2026-08-03T17:45:00Z"), end: iso("2026-08-03T18:15:00Z") };
    expect(capacityBusy([a, b, c], 3)).toEqual([{ start: c.start, end: a.end }]);
  });
});

describe("appointmentBusy (FrontDesk's own bookings)", () => {
  const appt = (h: number, serviceId: string | null = "s1") => ({
    startAt: new Date(Date.UTC(2026, 7, 3, h)),
    endAt: new Date(Date.UTC(2026, 7, 3, h + 1)),
    serviceId,
  });

  it("solo business: any appointment blocks its time", () => {
    expect(appointmentBusy([appt(17)], { serviceCapacity: 1 })).toHaveLength(1);
  });

  it("a team of two: one appointment leaves the time open, two close it", () => {
    expect(appointmentBusy([appt(17)], { staffCapacity: 2 })).toEqual([]);
    expect(appointmentBusy([appt(17), appt(17)], { staffCapacity: 2 })).toHaveLength(1);
  });

  it("a service with two providers counts only its own bookings", () => {
    expect(appointmentBusy([appt(17, "s1"), appt(17, "other")], { serviceId: "s1", serviceCapacity: 2 })).toEqual([]);
    expect(appointmentBusy([appt(17, "s1"), appt(17, "s1")], { serviceId: "s1", serviceCapacity: 2 })).toHaveLength(1);
  });

  it("an appointment with no end time holds 30 minutes", () => {
    const [b] = appointmentBusy([{ startAt: new Date(Date.UTC(2026, 7, 3, 17)), endAt: null, serviceId: null }], {});
    expect(Date.parse(b.end) - Date.parse(b.start)).toBe(30 * 60_000);
  });
});
