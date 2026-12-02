import { describe, expect, it } from "vitest";
import {
  cleanConflictCheck,
  CONFLICT_CHECK_MAX,
  isLawFirm,
  verticalIntakeRules,
  withConflictCheck,
} from "./vertical-intake";
import { buildGeneralPrompt, type BuildPromptInput } from "./prompt";
import { buildAgentTools } from "./retell";
import { vocabFor } from "./vocab";

const prompt = (client: Partial<BuildPromptInput["client"]>) =>
  buildGeneralPrompt({
    agentName: "Riley",
    client: { name: "Test Co", timezone: "America/New_York", recordingDisclosureEnabled: true, escalationNumber: "+13055550100", ...client } as BuildPromptInput["client"],
    services: [],
    hours: [],
    knowledge: [],
  });

describe("isLawFirm", () => {
  it("recognises legal practices", () => {
    for (const i of ["Law firm", "Law Offices of Diaz", "Family law", "Personal injury attorney", "Legal services", "Immigration lawyer", "Estate planning"]) {
      expect(isLawFirm(i)).toBe(true);
    }
  });
  it("does not mistake lawn care (or anything else) for a law office", () => {
    for (const i of ["Lawn care", "Lawn & landscaping", "Plumbing", "Dental", "", null, undefined]) {
      expect(isLawFirm(i)).toBe(false);
    }
    // The shared vocabulary had the same substring bug: lawn care was "clients" with "consultations".
    expect(vocabFor("Lawn care").appointment).toBe("appointment");
    expect(vocabFor("Law firm").appointment).toBe("consultation");
  });
});

describe("law offices: quick conflict check before a consultation", () => {
  it("the prompt asks for the other party once, without legal advice or case details", () => {
    const p = prompt({ industry: "Law firm" });
    expect(p).toMatch(/Conflict check: before you book a consultation/);
    expect(p).toMatch(/Who is the other party in this matter\?/);
    expect(p).toMatch(/conflict_check on book_appointment/);
    expect(p).toMatch(/never give legal advice/);
    expect(p).toMatch(/prefer not to say, that's fine/);
  });
  it("with no calendar, the check goes on the message instead", () => {
    const p = prompt({ industry: "Law firm", bookingEnabled: false });
    expect(p).toMatch(/before you take a message about a consultation/);
  });
  it("is not asked of anyone else", () => {
    for (const industry of ["Dental", "Plumbing", "Lawn care"]) {
      expect(prompt({ industry })).not.toMatch(/Conflict check/);
    }
  });
  it("book_appointment and take_message carry conflict_check only for a law office", () => {
    const on = buildAgentTools("https://x.test", "c1", null, "always", null, false, null, false, {}, { conflictCheck: true });
    for (const n of ["book_appointment", "take_message"]) {
      const t = on.find((x) => x.name === n) as unknown as { parameters: { properties: Record<string, unknown>; required: string[] } };
      expect(t.parameters.properties.conflict_check).toBeTruthy();
      // Optional: a caller who declines must never block a booking.
      expect(t.parameters.required).not.toContain("conflict_check");
    }
    const off = buildAgentTools("https://x.test", "c1", null);
    for (const n of ["book_appointment", "take_message"]) {
      const t = off.find((x) => x.name === n) as unknown as { parameters: { properties: Record<string, unknown> } };
      expect(t.parameters.properties.conflict_check).toBeUndefined();
    }
  });
  it("offers to text the intake form only when the owner configured one", () => {
    expect(prompt({ industry: "Law firm", callerLinkKinds: ["intake"] })).toMatch(/offer to text it \(send_caller_link kind intake\)/);
    expect(prompt({ industry: "Law firm" })).not.toMatch(/kind intake/);
  });
});

describe("conflict-check storage", () => {
  it("is kept one-line and capped, and ignored for non-law businesses", () => {
    expect(cleanConflictCheck("  Acme   Corp \n <b>x</b> ", "Law firm")).toBe("Acme Corp b x /b");
    expect(cleanConflictCheck("x".repeat(500), "Law firm")?.length).toBe(CONFLICT_CHECK_MAX);
    expect(cleanConflictCheck("declined", "Law firm")).toBe("declined");
    expect(cleanConflictCheck("Acme", "Plumbing")).toBeNull();
    expect(cleanConflictCheck("", "Law firm")).toBeNull();
    expect(cleanConflictCheck({ a: 1 }, "Law firm")).toBeNull();
  });
  it("is appended to a lead's message once, not stacked by a repeated take_message", () => {
    const once = withConflictCheck("Wants a consult", "Acme Corp");
    expect(once).toBe("Wants a consult\nConflict check (other party): Acme Corp");
    expect(withConflictCheck(once, "Acme Corp")).toBe(once);
    expect(withConflictCheck(null, "Acme Corp")).toBe("Conflict check (other party): Acme Corp");
    expect(withConflictCheck("hi", null)).toBe("hi");
  });
});

describe("trades: what's wrong, service address, and a photo by text", () => {
  it("asks what's going on and still requires the service address", () => {
    for (const industry of ["Plumbing", "HVAC", "Electrical", "Locksmith", "Home services"]) {
      const p = prompt({ industry });
      expect(p).toMatch(/ask "What's going on\?"/);
      expect(p).toMatch(/every booking and every message needs the service address/);
    }
  });
  it("offers a photo link only when the owner configured one, never for an emergency", () => {
    const withPhotos = prompt({ industry: "Plumbing", callerLinkKinds: ["photos"] });
    expect(withPhotos).toMatch(/send a photo of it\?/);
    expect(withPhotos).toMatch(/send_caller_link with kind photos/);
    expect(withPhotos).toMatch(/never during an emergency/);
    expect(withPhotos).toMatch(/never hold up a booking or message for one/);
    expect(prompt({ industry: "Plumbing" })).not.toMatch(/send a photo of it/);
    expect(prompt({ industry: "Plumbing", callerLinkKinds: ["booking"] })).not.toMatch(/send a photo of it/);
  });
  it("does not ask a dentist or a law office about repairs or photos", () => {
    expect(prompt({ industry: "Dental", callerLinkKinds: ["photos"] })).not.toMatch(/What's going on/);
    expect(prompt({ industry: "Law firm", callerLinkKinds: ["photos"] })).not.toMatch(/What's going on/);
  });
  it("verticalIntakeRules is empty for other businesses", () => {
    expect(verticalIntakeRules({ industry: "Dental", linkKinds: ["photos", "intake"], canBook: true })).toEqual([]);
  });
});
