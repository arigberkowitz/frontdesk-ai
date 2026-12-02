import { describe, expect, it, vi } from "vitest";

/**
 * What a business's own settings turn into on the live agent: the optional
 * tools (mid-call links, backup on-call, conflict check) and the prompt must
 * always agree, from the one place both are built.
 */

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/plan-access", () => ({ planAccessFor: async () => ({ has: () => false }) }));
vi.mock("@/lib/data/clients", () => ({ getClient: vi.fn(async () => null) }));

const { agentToolExtrasFor, agentToolsFor, buildPromptForClient, emergencyBackupFor } = await import("./agent-publish");
import type { ClientWithRelations } from "@/lib/data/clients";

const client = (over: Record<string, unknown> = {}) =>
  ({
    id: "c1",
    name: "Ace Plumbing",
    industry: "Plumbing",
    websiteUrl: "acemeplumbing.com",
    timezone: "America/New_York",
    escalationNumber: "+13055550100",
    waitlistEnabled: false,
    recordingDisclosureEnabled: true,
    humanHandoffEnabled: true,
    languages: "en",
    setupFlags: {},
    businessHours: [],
    services: [],
    knowledgeItems: [],
    providers: [],
    ...over,
  }) as unknown as ClientWithRelations;

describe("emergencyBackupFor", () => {
  const flags = (e: Record<string, unknown>) => ({ emergency: { transfer247: true, onCallNumber: "+13055550199", ...e } });
  it("is the backup only when there is a primary to try first and it's a different number", () => {
    expect(emergencyBackupFor(client({ setupFlags: flags({ backupNumber: "+13055550188" }) }))).toBe("+13055550188");
    expect(emergencyBackupFor(client({ setupFlags: flags({ backupNumber: "+13055550199" }) }))).toBeNull();
    expect(emergencyBackupFor(client({ setupFlags: flags({ backupNumber: "garbage" }) }))).toBeNull();
    expect(emergencyBackupFor(client({ setupFlags: flags({}) }))).toBeNull();
    // 24/7 transfer off: nobody is on call, so no backup either.
    expect(emergencyBackupFor(client({ setupFlags: flags({ transfer247: false, backupNumber: "+13055550188" }) }))).toBeNull();
  });
});

describe("tools and prompt agree", () => {
  const setupFlags = {
    emergency: { transfer247: true, onCallNumber: "+13055550199", backupNumber: "+13055550188" },
    callerLinks: { photoUrl: "https://acme.com/photos" },
  };

  it("a configured business gets the link tool, the backup tool, and prompt rules for both", () => {
    const c = client({ setupFlags });
    expect(agentToolExtrasFor(c)).toEqual({
      callerLinkKinds: ["photos", "website"],
      emergencyBackupNumber: "+13055550188",
      conflictCheck: false,
    });
    const names = agentToolsFor(c, "c1").map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["send_caller_link", "transfer_emergency", "transfer_emergency_backup"]));
    const prompt = buildPromptForClient(c);
    expect(prompt).toMatch(/send_caller_link/);
    expect(prompt).toMatch(/transfer_emergency_backup/);
    expect(prompt).toMatch(/send_caller_link with kind photos/);
  });

  it("an unconfigured business with no website gets none of it", () => {
    const c = client({ websiteUrl: null });
    expect(agentToolExtrasFor(c)).toEqual({ callerLinkKinds: [], emergencyBackupNumber: null, conflictCheck: false });
    const names = agentToolsFor(c, "c1").map((t) => t.name);
    expect(names).not.toContain("send_caller_link");
    expect(names).not.toContain("transfer_emergency_backup");
    const prompt = buildPromptForClient(c);
    expect(prompt).not.toMatch(/send_caller_link/);
    expect(prompt).not.toMatch(/transfer_emergency_backup/);
  });

  it("a law office gets the conflict_check field on its tools and the rule in its prompt", () => {
    const c = client({ industry: "Family law firm", setupFlags: { callerLinks: { intakeUrl: "https://firm.com/intake" } } });
    expect(agentToolExtrasFor(c).conflictCheck).toBe(true);
    const book = agentToolsFor(c, "c1").find((t) => t.name === "book_appointment") as unknown as {
      parameters: { properties: Record<string, unknown> };
    };
    expect(book.parameters.properties.conflict_check).toBeTruthy();
    expect(buildPromptForClient(c)).toMatch(/Who is the other party in this matter\?/);
  });
});
