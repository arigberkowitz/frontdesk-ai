import { describe, expect, it } from "vitest";
import { buildAgentTools } from "./retell";
import { buildGeneralPrompt, type BuildPromptInput } from "./prompt";

/**
 * On-call roster for real emergencies (trades). A primary on-call number
 * already existed (transfer_emergency); this adds an optional second person,
 * tried once after the first doesn't connect. 911-style life-safety situations
 * are untouched: the 911 instruction still comes first.
 */

const tools = (primary: string | null, backup?: string | null, escalation: string | null = "+13055550100") =>
  buildAgentTools("https://x.test", "c1", escalation, "always", null, false, primary, false, {}, { emergencyBackupNumber: backup });
const names = (t: ReturnType<typeof tools>) => t.map((x) => x.name);

const prompt = (client: Partial<BuildPromptInput["client"]> = {}) =>
  buildGeneralPrompt({
    agentName: "Riley",
    client: { name: "Ace Plumbing", industry: "Plumbing", timezone: "America/New_York", recordingDisclosureEnabled: true, escalationNumber: "+13055550100", emergencyTransfer247: true, ...client } as BuildPromptInput["client"],
    services: [],
    hours: [],
    knowledge: [],
  });

describe("transfer_emergency_backup", () => {
  it("is attached only with a primary AND a different, valid backup", () => {
    expect(names(tools("+13055550199", "(305) 555-0188"))).toContain("transfer_emergency_backup");
    expect(names(tools("+13055550199", null))).not.toContain("transfer_emergency_backup");
    expect(names(tools("+13055550199", "+13055550199"))).not.toContain("transfer_emergency_backup");
    expect(names(tools("+13055550199", "not a number"))).not.toContain("transfer_emergency_backup");
    expect(names(tools(null, "+13055550188"))).not.toContain("transfer_emergency_backup");
  });

  it("dials the backup number, is a warm transfer with human detection, and is for failures only", () => {
    const t = tools("+13055550199", "(305) 555-0188").find((x) => x.name === "transfer_emergency_backup") as unknown as {
      type: string;
      description: string;
      transfer_destination: { number: string };
      transfer_option: { type: string; opt_out_human_detection: boolean };
    };
    expect(t.type).toBe("transfer_call");
    expect(t.transfer_destination.number).toBe("+13055550188");
    expect(t.transfer_option).toMatchObject({ type: "warm_transfer", opt_out_human_detection: false });
    expect(t.description).toMatch(/ONLY after transfer_emergency failed/);
    expect(t.description).toMatch(/at most once/);
  });

  it("the primary on-call number still goes to transfer_emergency, unchanged", () => {
    const t = tools("+13055550199", "+13055550188").find((x) => x.name === "transfer_emergency") as unknown as {
      transfer_destination: { number: string };
    };
    expect(t.transfer_destination.number).toBe("+13055550199");
  });
});

describe("the prompt", () => {
  it("tries the backup once after the first on-call person doesn't pick up, then takes an urgent message", () => {
    const p = prompt({ emergencyBackup: true });
    expect(p).toMatch(/If nobody picks up, use transfer_emergency_backup once to try the second on-call person/);
    expect(p).toMatch(/take a message with take_message and emergency set to true/);
    expect(p).toMatch(/transfer_emergency_backup may be tried once after transfer_emergency fails/);
  });

  it("says nothing about a backup when there isn't one", () => {
    expect(prompt({ emergencyBackup: false })).not.toMatch(/transfer_emergency_backup/);
    expect(prompt()).not.toMatch(/transfer_emergency_backup/);
  });

  it("life-safety still comes first and the emergency route is never used for it", () => {
    const p = prompt({ emergencyBackup: true });
    expect(p).toMatch(/the 911 instruction always comes first/);
    expect(p).toMatch(/gas smell, fire, trouble breathing, injury/);
  });

  it("an on-call number with no general transfer number still gets its emergency instruction", () => {
    // Used to require a general escalation number, leaving transfer_emergency attached but never mentioned.
    const p = prompt({ escalationNumber: null, emergencyTransfer247: true });
    expect(p).toMatch(/use transfer_emergency immediately/);
  });
});
