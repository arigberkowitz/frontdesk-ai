import { describe, expect, it } from "vitest";
import {
  availableCallerLinkKinds,
  availableCallerLinks,
  callerLinkPromptRule,
  cleanLinkUrl,
  linkConsentWordingFor,
  linkTextBody,
  parseCallerLinks,
} from "./caller-links";
import { CONSENT_COVERAGE, coveredPhones } from "./data/sms-consents";
import { buildAgentTools } from "./retell";
import { buildGeneralPrompt } from "./prompt";

describe("cleanLinkUrl", () => {
  it("accepts https links and adds https:// to a bare domain", () => {
    expect(cleanLinkUrl("https://acme.com/book")).toBe("https://acme.com/book");
    expect(cleanLinkUrl("acme.com/send-photos")).toBe("https://acme.com/send-photos");
    expect(cleanLinkUrl("  https://forms.acme.com/intake?src=ai  ")).toBe("https://forms.acme.com/intake?src=ai");
  });
  it("refuses anything unsafe to text a stranger", () => {
    for (const bad of [
      "http://acme.com",
      "javascript:alert(1)",
      "https://user:pw@acme.com",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://192.168.1.5/x",
      "https://intranet/x",
      "https://printer.local/x",
      "https://acme.com/has space",
      "https://[::1]/x",
      "https://" + "a".repeat(300) + ".com",
      "",
      null,
      undefined,
    ]) {
      expect(cleanLinkUrl(bad as string | null)).toBeNull();
    }
  });
});

describe("owner's saved links", () => {
  const flags = { callerLinks: { bookingUrl: "https://acme.com/book", photoUrl: "http://bad.example.com", intakeUrl: "forms.acme.com/intake" } };
  it("re-validates on read: a bad stored value is dropped, not texted", () => {
    expect(parseCallerLinks(flags)).toEqual({
      bookingUrl: "https://acme.com/book",
      intakeUrl: "https://forms.acme.com/intake",
    });
    expect(parseCallerLinks(null)).toEqual({});
    expect(parseCallerLinks({ callerLinks: "nope" })).toEqual({});
  });
  it("adds the website as a fourth link and lists kinds in a stable order", () => {
    expect(availableCallerLinks(flags, "acme.com")).toMatchObject({
      booking: "https://acme.com/book",
      intake: "https://forms.acme.com/intake",
      website: "https://acme.com/",
    });
    expect(availableCallerLinkKinds(flags, "acme.com")).toEqual(["booking", "intake", "website"]);
    expect(availableCallerLinkKinds({}, null)).toEqual([]);
  });
});

describe("the text itself", () => {
  it("names the business, says what it is, and carries STOP language", () => {
    const body = linkTextBody({ business: "Ace Plumbing", kind: "photos", url: "https://acme.com/p" });
    expect(body).toBe("Ace Plumbing: here's the link you asked for, to send us photos: https://acme.com/p Reply STOP to opt out.");
    expect(linkTextBody({ business: "Ace", kind: "booking", url: "https://a.co/b", language: "es" })).toMatch(/Responda STOP/);
  });
});

describe("consent for the link text", () => {
  it("is stored as link-v1 (in the caller's language when not English)", () => {
    expect(linkConsentWordingFor(null)).toBe("link-v1");
    expect(linkConsentWordingFor("en")).toBe("link-v1");
    expect(linkConsentWordingFor("es")).toBe("link-v1-es");
  });
  it("covers ONLY the link text; booking and other consents don't cover it, and it covers nothing else", () => {
    const rows = [
      { phone: "+14155550100", wording: "link-v1" },
      { phone: "+14155550101", wording: "booking-v2" },
      { phone: "+14155550102", wording: "message-v1" },
    ];
    expect([...coveredPhones(rows, "caller_link")]).toEqual(["14155550100"]);
    for (const purpose of Object.keys(CONSENT_COVERAGE) as (keyof typeof CONSENT_COVERAGE)[]) {
      if (purpose === "caller_link") continue;
      expect(coveredPhones([rows[0]!], purpose).size).toBe(0);
    }
  });
});

describe("the tool and the prompt follow the owner's links", () => {
  const tools = (kinds: Parameters<typeof buildAgentTools>[9]) =>
    buildAgentTools("https://app.test", "c1", null, "always", null, false, null, false, {}, kinds);

  it("no links configured: no send_caller_link tool", () => {
    expect(tools({}).some((t) => t.name === "send_caller_link")).toBe(false);
    expect(tools({ callerLinkKinds: [] }).some((t) => t.name === "send_caller_link")).toBe(false);
  });

  it("links configured: a custom tool limited to those kinds, requiring the caller's yes", () => {
    const t = tools({ callerLinkKinds: ["booking", "photos"] }).find((x) => x.name === "send_caller_link") as unknown as {
      type: string;
      url: string;
      speak_during_execution: boolean;
      parameters: { properties: { kind: { enum: string[] } }; required: string[] };
    };
    expect(t.type).toBe("custom");
    expect(t.url).toContain("/api/agent-tools/send-link?client=c1");
    expect(t.speak_during_execution).toBe(false);
    expect(t.parameters.properties.kind.enum).toEqual(["booking", "photos"]);
    expect(t.parameters.required).toEqual(["kind", "caller_agreed"]);
    // The tool takes NO phone argument: it texts the number the caller is calling from.
    expect(Object.keys(t.parameters.properties)).not.toContain("phone");
  });

  const prompt = (callerLinkKinds: ("booking" | "photos" | "intake" | "website")[]) =>
    buildGeneralPrompt({
      agentName: "Riley",
      client: { name: "Ace Plumbing", industry: "Dental", timezone: "America/New_York", recordingDisclosureEnabled: true, callerLinkKinds },
      services: [],
      hours: [],
      knowledge: [],
    });

  it("the prompt only talks about links when some exist, and asks the exact consent question first", () => {
    expect(prompt([])).not.toMatch(/send_caller_link/);
    const p = prompt(["booking"]);
    expect(p).toMatch(/send_caller_link/);
    expect(p).toContain("Would you like me to text you that link? It's one text from Ace Plumbing, message and data rates may apply, and you can reply STOP at any time.");
    expect(p).toMatch(/never during an emergency/);
    expect(p).toMatch(/only to the number they are calling from/);
  });

  it("offers only the kinds that exist", () => {
    const rule = callerLinkPromptRule(["intake"], { business: "Law Co", spanish: false })!;
    expect(rule).toContain('"intake"');
    expect(rule).not.toContain('"photos" when');
    expect(callerLinkPromptRule([], { business: "x", spanish: false })).toBeNull();
  });
});
