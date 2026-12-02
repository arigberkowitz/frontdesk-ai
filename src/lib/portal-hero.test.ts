import { describe, expect, it } from "vitest";
import { countOnDay, dayKeyInZone, firstLoginLayout, greetingForHour, heroStatus, hourInZone } from "./portal-hero";

describe("portal hero helpers", () => {
  it("greets by business-local time of day", () => {
    expect(greetingForHour(8)).toBe("Good morning");
    expect(greetingForHour(13)).toBe("Good afternoon");
    expect(greetingForHour(20)).toBe("Good evening");
    expect(greetingForHour(2)).toBe("Good evening");
  });

  it("reads the hour in the business timezone, not the server's", () => {
    const at = new Date("2026-09-30T15:30:00Z");
    expect(hourInZone(at, "America/New_York")).toBe(11);
    expect(hourInZone(at, "America/Los_Angeles")).toBe(8);
    expect(hourInZone(at, "Not/AZone")).toBe(at.getHours());
  });

  it("counts things that happened today in the business timezone", () => {
    const now = new Date("2026-10-01T02:00:00Z"); // Sep 30, 10pm in New York
    expect(dayKeyInZone(now, "America/New_York")).toBe("2026-09-30");
    const dates = [
      new Date("2026-09-30T14:00:00Z"), // today in NY
      new Date("2026-10-01T01:00:00Z"), // today in NY (9pm)
      new Date("2026-09-29T14:00:00Z"), // yesterday
      null,
    ];
    expect(countOnDay(dates, now, "America/New_York")).toBe(2);
  });

  it("picks paused, live or finish-setup", () => {
    expect(heroStatus({ clientStatus: "paused", aiLive: true, setupDone: 9, setupTotal: 9 }).tone).toBe("paused");
    expect(heroStatus({ clientStatus: "trial", aiLive: true, setupDone: 7, setupTotal: 9 }).tone).toBe("live");
    // A free trial that ended unpaid doesn't claim to be live: it only takes messages.
    expect(heroStatus({ clientStatus: "trial", aiLive: true, setupDone: 9, setupTotal: 9, trialEnded: true })).toEqual({
      tone: "paused",
      label: "Your AI is only taking messages",
    });
    expect(heroStatus({ clientStatus: "trial", aiLive: false, setupDone: 3, setupTotal: 9, trialEnded: true }).label).toBe(
      "Free trial ended · pick a plan to turn it back on",
    );
    expect(heroStatus({ clientStatus: "live", aiLive: true, setupDone: 9, setupTotal: 9, trialEnded: true }).tone).toBe("live");
    const s = heroStatus({ clientStatus: "draft", aiLive: false, setupDone: 3, setupTotal: 9 });
    expect(s.tone).toBe("setup");
    expect(s.label).toContain("3 of 9");
  });
});

describe("firstLoginLayout", () => {
  // An owner with zero calls used to land on ~10 sections and ~19 switches.
  it("folds the optional sections away until the first call lands", () => {
    expect(firstLoginLayout({ totalCalls: 0 })).toEqual({ collapseOptional: true, openOptional: false });
  });
  it("shows everything once there has been a call", () => {
    expect(firstLoginLayout({ totalCalls: 1 })).toEqual({ collapseOptional: false, openOptional: false });
  });
  it("?show=more opens the drawer for a zero-call owner, and means nothing after the first call", () => {
    expect(firstLoginLayout({ totalCalls: 0, show: "more" }).openOptional).toBe(true);
    expect(firstLoginLayout({ totalCalls: 5, show: "more" }).openOptional).toBe(false);
    expect(firstLoginLayout({ totalCalls: 0, show: "blocked" }).openOptional).toBe(false);
  });
});
