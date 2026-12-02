import { describe, expect, it } from "vitest";
import { buildGeneralPrompt, LIFE_SAFETY_RULE, RULES_PRECEDENCE, type BuildPromptInput } from "./prompt";
import { buildAgentTools } from "./retell";

const prompt = (client: Partial<BuildPromptInput["client"]> = {}) =>
  buildGeneralPrompt({
    agentName: "Riley",
    client: {
      name: "Ace Plumbing",
      industry: "Plumbing",
      timezone: "America/New_York",
      escalationNumber: "+13055550100",
      ...client,
    } as BuildPromptInput["client"],
    services: [],
    hours: [],
    knowledge: [],
  });

const MODES: Array<[string, Partial<BuildPromptInput["client"]>]> = [
  ["transfer anytime", { handoffMode: "always" }],
  ["transfer in opening hours only", { handoffMode: "open_hours" }],
  ["24/7 emergency transfer", { emergencyTransfer247: true, handoffMode: "open_hours" }],
  ["nobody to transfer to", { handoffMode: "never" }],
  ["no transfer number", { escalationNumber: null }],
];

describe("life-safety emergencies: 911 comes first", () => {
  for (const [label, client] of MODES) {
    describe(label, () => {
      const p = prompt(client);
      const rules = p.slice(p.indexOf("\n# Rules\n")).split("\n").filter((l) => l.startsWith("- "));

      it("has the life-safety rule as the second rule, right after the precedence rule", () => {
        expect(rules[0]).toBe(`- ${RULES_PRECEDENCE}`);
        expect(rules[1]).toBe(`- ${LIFE_SAFETY_RULE}`);
      });

      it("never tells the agent to collect a name or address, or transfer, before 911 for a gas smell or trouble breathing", () => {
        // The old wording put "a gas smell … trouble breathing" in the list that
        // said "get their name and the address first, then transfer".
        expect(p).not.toMatch(/a gas smell, flooding/);
        const propertyRule = rules.find((r) => r.includes("Emergencies come first"))!;
        // Gas smell / trouble breathing / injury are no longer in the "name and
        // address first, then transfer" list; they point back to the 911 rule.
        expect(propertyRule).not.toMatch(/no heat, a gas smell|severe pain/);
        expect(propertyRule).toMatch(/life-safety rule above/);
        expect(propertyRule).toMatch(/911/);
      });
    });
  }

  it("the rule says to tell the caller to hang up and call 911 BEFORE name, address, any question or transfer", () => {
    expect(LIFE_SAFETY_RULE).toMatch(/before asking for a name or address/);
    expect(LIFE_SAFETY_RULE).toMatch(/before any transfer/);
    expect(LIFE_SAFETY_RULE).toMatch(/hang up and call 911 right now/);
    expect(LIFE_SAFETY_RULE).toMatch(/do not attempt a transfer until they have heard it/);
  });

  it("names the life-safety situations", () => {
    for (const w of ["gas smell", "fire", "trouble breathing", "chest pain", "choking", "unconscious", "severe bleeding", "overdose"]) {
      expect(LIFE_SAFETY_RULE).toContain(w);
    }
  });

  it("the transfer tools don't invite a transfer for a gas smell ahead of 911", () => {
    const tools = buildAgentTools("https://x.test", "c1", "+13055550100", "open_hours", null, false, "+13055550199");
    const emergency = tools.find((t) => t.name === "transfer_emergency") as { description: string };
    expect(emergency.description).not.toMatch(/flooding, burst pipe, no heat, gas smell/);
    expect(emergency.description).toMatch(/911/);
    const msg = tools.find((t) => t.name === "take_message") as { parameters: { properties: { emergency: { description: string } } } };
    expect(msg.parameters.properties.emergency.description).not.toMatch(/gas smell, no power/);
    expect(msg.parameters.properties.emergency.description).toMatch(/911/);
  });
});
