import { describe, expect, it } from "vitest";
import {
  bookedValueLabel,
  dayRecapDue,
  dayRecapEnabled,
  dayRecapWindow,
  hasRecapNews,
  rankCallbacks,
  renderDayRecapText,
  type DayRecapFacts,
  type RecapCallback,
} from "./day-recap";

const cb = (over: Partial<RecapCallback> = {}): RecapCallback => ({
  leadId: "L1",
  name: "Sam",
  phone: "+14155550100",
  reason: "Leak under the sink. Wants someone today.",
  urgent: false,
  createdAt: new Date("2026-12-02T20:00:00Z"),
  ...over,
});
const facts = (over: Partial<DayRecapFacts> = {}): DayRecapFacts => ({
  calls: 6,
  booked: 2,
  bookedValueCents: 24_000,
  unpricedBookings: 0,
  callbackCount: 1,
  callbacks: [cb()],
  ...over,
});
const BASE = "https://app.test/";

describe("renderDayRecapText", () => {
  it("is the crisp scannable text: calls, booked ($), call-backs, tap-to-call, link", () => {
    const t = renderDayRecapText({ businessName: "Acme Plumbing", facts: facts(), baseUrl: BASE })!;
    expect(t).toBe(
      [
        "Today at Acme Plumbing: 6 calls, 2 booked ($240), 1 needs a call back.",
        "Tap to call: Sam (415) 555-0100 — Leak under the sink",
        "https://app.test/portal/leads",
      ].join("\n"),
    );
  });

  it("fits in a couple of SMS segments", () => {
    const t = renderDayRecapText({ businessName: "Acme Plumbing", facts: facts(), baseUrl: BASE })!;
    expect(t.length).toBeLessThan(200);
  });

  it("lists at most two call-backs and counts the rest", () => {
    const t = renderDayRecapText({
      businessName: "Acme",
      facts: facts({ callbackCount: 5, callbacks: [cb(), cb({ leadId: "L2", name: "Pat", phone: "+14155550101" })] }),
      baseUrl: BASE,
    })!;
    expect(t).toContain("5 need a call back");
    expect(t).toContain("Sam (415) 555-0100");
    expect(t).toContain("Pat (415) 555-0101");
    expect(t).toContain("+3 more");
  });

  it("a $ figure with some unpriced bookings is a floor (+), never an invention", () => {
    expect(bookedValueLabel({ bookedValueCents: 24_000, unpricedBookings: 1 })).toBe(" ($240+)");
    expect(bookedValueLabel({ bookedValueCents: 24_000, unpricedBookings: 0 })).toBe(" ($240)");
    expect(bookedValueLabel({ bookedValueCents: null, unpricedBookings: 2 })).toBe("");
    const t = renderDayRecapText({ businessName: "Acme", facts: facts({ bookedValueCents: null }), baseUrl: BASE })!;
    expect(t).toContain("2 booked,");
    expect(t).not.toContain("$");
  });

  it("nothing waiting: says so and links to the calls", () => {
    const t = renderDayRecapText({
      businessName: "Acme",
      facts: facts({ callbackCount: 0, callbacks: [] }),
      baseUrl: BASE,
    })!;
    expect(t).toContain("no call-backs waiting");
    expect(t).not.toContain("Tap to call");
    expect(t.endsWith("https://app.test/portal/calls")).toBe(true);
  });

  it("a caller who left no name or reason is still callable", () => {
    const t = renderDayRecapText({
      businessName: "Acme",
      facts: facts({ callbacks: [cb({ name: null, reason: null })] }),
      baseUrl: BASE,
    })!;
    expect(t).toContain("Tap to call: Caller (415) 555-0100");
  });

  it("singular wording", () => {
    const t = renderDayRecapText({
      businessName: "Acme",
      facts: facts({ calls: 1, booked: 1, bookedValueCents: null }),
      baseUrl: BASE,
    })!;
    expect(t).toContain("1 call,");
  });

  it("a day with nothing to report sends nothing", () => {
    const quiet = facts({ calls: 0, booked: 0, bookedValueCents: null, callbackCount: 0, callbacks: [] });
    expect(hasRecapNews(quiet)).toBe(false);
    expect(renderDayRecapText({ businessName: "Acme", facts: quiet, baseUrl: BASE })).toBeNull();
  });
});

describe("rankCallbacks", () => {
  it("urgent first, then newest", () => {
    const a = cb({ leadId: "a", createdAt: new Date("2026-12-02T10:00:00Z") });
    const b = cb({ leadId: "b", createdAt: new Date("2026-12-02T18:00:00Z") });
    const c = cb({ leadId: "c", urgent: true, createdAt: new Date("2026-12-02T09:00:00Z") });
    expect(rankCallbacks([a, b, c]).map((x) => x.leadId)).toEqual(["c", "b", "a"]);
  });
});

describe("when it goes out", () => {
  it("only 5–8pm in the business's own timezone", () => {
    const at = new Date("2026-12-03T00:30:00Z"); // 7:30pm EST, 4:30pm PST
    expect(dayRecapDue(at, "America/New_York")).toBe(true);
    expect(dayRecapDue(at, "America/Los_Angeles")).toBe(false);
    expect(dayRecapDue(new Date("2026-12-03T01:30:00Z"), "America/New_York")).toBe(false); // 8:30pm
    expect(dayRecapDue(at, "Not/AZone")).toBe(false);
  });
  it("'today' is the business's local day", () => {
    const w = dayRecapWindow(new Date("2026-12-03T00:30:00Z"), "America/New_York");
    expect(w.dayKey).toBe("2026-12-02");
    expect(w.todayStart.toISOString()).toBe("2026-12-02T05:00:00.000Z");
    expect(w.tomorrowStart.toISOString()).toBe("2026-12-03T05:00:00.000Z");
  });
  it("is opt-in", () => {
    expect(dayRecapEnabled({ setupFlags: null })).toBe(false);
    expect(dayRecapEnabled({ setupFlags: {} })).toBe(false);
    expect(dayRecapEnabled({ setupFlags: { dayRecapText: true } })).toBe(true);
  });
});
