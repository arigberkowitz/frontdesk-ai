import { describe, expect, it } from "vitest";
import { agoLabel, clientHealth, isExpectedToAnswer, type ClientHealthFacts } from "@/lib/client-health";

const NOW = new Date("2026-12-02T15:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const facts = (over: Partial<ClientHealthFacts> = {}): ClientHealthFacts => ({
  status: "live",
  hasNumber: true,
  lastCallAt: new Date(NOW.getTime() - 2 * HOUR),
  calendarConnected: true,
  forwardingVerifiedAt: "2026-11-20T10:00:00Z",
  forwardingDone: true,
  usedMinutes: 120,
  includedMinutes: 500,
  now: NOW,
  ...over,
});

describe("agoLabel", () => {
  it("reads minutes, hours, days", () => {
    expect(agoLabel(new Date(NOW.getTime() - 5 * 60_000), NOW)).toBe("5m ago");
    expect(agoLabel(new Date(NOW.getTime() - 3 * HOUR), NOW)).toBe("3h ago");
    expect(agoLabel(new Date(NOW.getTime() - 4 * DAY), NOW)).toBe("4d ago");
    expect(agoLabel(NOW, NOW)).toBe("1m ago");
  });
});

describe("clientHealth", () => {
  it("a healthy live client is all calm", () => {
    const h = clientHealth(facts());
    expect(h.lastCall).toMatchObject({ text: "2h ago", tone: "slate" });
    expect(h.calendar).toMatchObject({ text: "Connected", tone: "emerald" });
    expect(h.forwarding).toMatchObject({ text: "Verified", tone: "emerald" });
    expect(h.minutes).toMatchObject({ text: "120 / 500 min", tone: "slate" });
  });

  it("a live client with a number but no calls is flagged — forwarding probably isn't on", () => {
    const h = clientHealth(facts({ lastCallAt: null, forwardingVerifiedAt: undefined, forwardingDone: false }));
    expect(h.lastCall).toMatchObject({ text: "No calls yet", tone: "amber" });
    expect(h.forwarding).toMatchObject({ text: "Not verified", tone: "amber" });
  });

  it("a quiet week on a live line is flagged", () => {
    const h = clientHealth(facts({ lastCallAt: new Date(NOW.getTime() - 9 * DAY) }));
    expect(h.lastCall).toMatchObject({ text: "9d ago", tone: "amber" });
  });

  it("a missing calendar is flagged for an answering business only", () => {
    expect(clientHealth(facts({ calendarConnected: false })).calendar).toMatchObject({ text: "Not connected", tone: "amber" });
    expect(clientHealth(facts({ calendarConnected: false, status: "draft", hasNumber: false })).calendar.tone).toBe("slate");
  });

  it("an owner's 'I set it up' without a test is called out as untested", () => {
    const h = clientHealth(facts({ forwardingVerifiedAt: undefined, forwardingDone: true }));
    expect(h.forwarding).toMatchObject({ text: "Set, untested", tone: "amber" });
  });

  it("no number means no forwarding to verify, and nothing alarming", () => {
    const h = clientHealth(facts({ hasNumber: false, lastCallAt: null, status: "trial" }));
    expect(h.forwarding).toMatchObject({ text: "No number", tone: "slate" });
    expect(h.lastCall.tone).toBe("slate");
  });

  it("minutes turn amber near the cap and rose past it; no plan just shows usage", () => {
    expect(clientHealth(facts({ usedMinutes: 410 })).minutes.tone).toBe("amber");
    expect(clientHealth(facts({ usedMinutes: 520 })).minutes).toMatchObject({ tone: "rose", title: "Past the included minutes." });
    expect(clientHealth(facts({ includedMinutes: null, usedMinutes: 42 })).minutes).toMatchObject({ text: "42 min", tone: "slate" });
  });

  it("isExpectedToAnswer is live/trial with a number", () => {
    expect(isExpectedToAnswer("live", true)).toBe(true);
    expect(isExpectedToAnswer("trial", true)).toBe(true);
    expect(isExpectedToAnswer("paused", true)).toBe(false);
    expect(isExpectedToAnswer("live", false)).toBe(false);
  });
});
