import { describe, expect, it } from "vitest";
import {
  forwardingChangeEmail,
  forwardingNotice,
  modeForKind,
  planForwardingChange,
  planSwitchWarning,
  rescueSwitchKind,
  shouldShowForwardingBanner,
  trialLapseNotice,
  type ForwardingChange,
} from "@/lib/forwarding-change";

const AT = "2026-12-01T12:00:00.000Z";
const change = (over: Partial<ForwardingChange> = {}): ForwardingChange => ({
  at: AT,
  kind: "to_rescue",
  mode: "missed_only",
  number: "+14155550123",
  ...over,
});

describe("rescueSwitchKind", () => {
  it("flags a switch onto Missed-Call Rescue and off it", () => {
    expect(rescueSwitchKind("starter", "backup")).toBe("to_rescue");
    expect(rescueSwitchKind("pro", "backup")).toBe("to_rescue");
    expect(rescueSwitchKind("backup", "starter")).toBe("from_rescue");
    expect(rescueSwitchKind("backup", "pro")).toBe("from_rescue");
  });
  it("ignores switches that don't change how calls are answered", () => {
    expect(rescueSwitchKind("starter", "pro")).toBeNull();
    expect(rescueSwitchKind("pro", "starter")).toBeNull();
    expect(rescueSwitchKind("backup", "backup")).toBeNull();
    expect(rescueSwitchKind(null, "backup")).toBeNull();
    expect(rescueSwitchKind("starter", null)).toBeNull();
  });
});

describe("planForwardingChange", () => {
  it("a trial on 'answer every call' that buys Rescue is a switch too (the mode flips)", () => {
    expect(planForwardingChange(null, "backup", "all_calls", "missed_only")).toBe("to_rescue");
  });
  it("a first purchase that changes nothing about answering says nothing", () => {
    expect(planForwardingChange(null, "starter", "all_calls", undefined)).toBeNull();
    expect(planForwardingChange(null, "backup", "missed_only", undefined)).toBeNull();
  });
  it("a switch across Rescue wins regardless of the stored mode", () => {
    expect(planForwardingChange("starter", "backup", "missed_only", undefined)).toBe("to_rescue");
    expect(planForwardingChange("backup", "pro", "missed_only", "all_calls")).toBe("from_rescue");
  });
});

describe("modeForKind", () => {
  it("to Rescue is always missed-only; leaving it uses the new mode", () => {
    expect(modeForKind("to_rescue", "all_calls")).toBe("missed_only");
    expect(modeForKind("from_rescue", "all_calls")).toBe("all_calls");
    expect(modeForKind("from_rescue", "missed_only")).toBe("missed_only");
  });
});

describe("shouldShowForwardingBanner", () => {
  it("shows until a forwarding test passes after the change", () => {
    expect(shouldShowForwardingBanner({ forwardingChange: change() })).toBe(true);
    // A verification from BEFORE the change proves nothing about the new setup.
    expect(shouldShowForwardingBanner({ forwardingChange: change(), forwardingVerifiedAt: "2026-11-01T00:00:00Z" })).toBe(true);
    expect(shouldShowForwardingBanner({ forwardingChange: change(), forwardingVerifiedAt: "2026-12-02T00:00:00Z" })).toBe(false);
  });
  it("hides once dismissed, and with no notice at all", () => {
    expect(shouldShowForwardingBanner({ forwardingChange: change({ dismissedAt: AT }) })).toBe(false);
    expect(shouldShowForwardingBanner({})).toBe(false);
    expect(shouldShowForwardingBanner(null)).toBe(false);
  });
});

describe("forwardingNotice", () => {
  it("to Rescue: warns the owner's own phone will stop ringing and gives the undo code", () => {
    const n = forwardingNotice(change(), "+14155550123");
    const text = n.paragraphs.join(" ");
    expect(n.title).toMatch(/Missed-Call Rescue/);
    expect(text).toMatch(/stop ringing/);
    expect(text).toMatch(/\*73/);
    expect(text).toMatch(/\(415\) 555-0123/);
  });
  it("from Rescue: explains the AI now answers every call", () => {
    const text = forwardingNotice(change({ kind: "from_rescue", mode: "all_calls" }), "+14155550123").paragraphs.join(" ");
    expect(text).toMatch(/every call/);
    expect(text).toMatch(/\*72/);
  });
  it("new number: names both numbers and says callers hit a dead line", () => {
    const n = forwardingNotice(change({ kind: "new_number", mode: "all_calls", oldNumber: "+14155550100" }), "+14155550199");
    const text = n.paragraphs.join(" ");
    expect(n.title).toMatch(/new FrontDesk number/);
    expect(text).toContain("(415) 555-0199");
    expect(text).toContain("(415) 555-0100");
    expect(text).toMatch(/dead line/);
  });
});

describe("forwardingChangeEmail", () => {
  it("to Rescue carries the conditional-forwarding codes, the undo, and the test link", () => {
    const m = forwardingChangeEmail({ businessName: "Nick's", change: change(), aiNumber: "+14155550123", appUrl: "https://app.test/" });
    expect(m.subject).toMatch(/Nick's/);
    expect(m.subject).toMatch(/update your call forwarding/);
    expect(m.text).toMatch(/\*90|\*92/); // busy / no-answer codes, not forward-everything
    expect(m.text).toMatch(/\*91/);
    expect(m.text).toContain("https://app.test/portal/settings/phone");
    expect(m.html).toContain("<strong>");
  });
  it("a new number email says so in the subject and uses the all-calls codes", () => {
    const m = forwardingChangeEmail({
      businessName: "Nick's",
      change: change({ kind: "new_number", mode: "all_calls", oldNumber: "+14155550100" }),
      aiNumber: "+14155550199",
      appUrl: "https://app.test",
    });
    expect(m.subject).toMatch(/new FrontDesk number/);
    expect(m.text).toMatch(/\*72/);
    expect(m.text).toContain("(415) 555-0199");
  });
  it("escapes the business-controlled text in HTML", () => {
    const m = forwardingChangeEmail({ businessName: "<b>x</b>", change: change(), aiNumber: "+14155550123", appUrl: "https://a" });
    expect(m.html).not.toContain("<b>x</b>");
  });
});

describe("planSwitchWarning / trialLapseNotice", () => {
  it("warns before a switch off Rescue and before a switch onto it", () => {
    expect(planSwitchWarning("backup", ["starter", "pro"])).toMatch(/update your call forwarding/);
    expect(planSwitchWarning("starter", ["backup", "pro"])).toMatch(/your own phone stops ringing/);
  });
  it("says nothing when no offered plan crosses the line", () => {
    expect(planSwitchWarning("starter", ["pro"])).toBeNull();
  });
  it("surfaces the grace window before the number goes", () => {
    const t = trialLapseNotice({ hasNumber: true, releasedOn: "Dec 5" });
    expect(t).toContain("held until Dec 5");
    expect(t).toMatch(/new number/);
  });
  it("after release: a plan means a new number and forwarding to redo", () => {
    expect(trialLapseNotice({ hasNumber: false, releasedOn: null })).toMatch(/released.*new number.*forwarding/);
  });
});
