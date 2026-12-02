import { beforeEach, describe, expect, it, vi } from "vitest";

/** The recording notice and Retell's own recording storage must move together. */

const m = vi.hoisted(() => ({
  agentUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  llmUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  client: {} as Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/retell", async (orig) => ({
  ...(await orig<typeof import("@/lib/retell")>()),
  getRetellClient: () => ({ llm: { update: m.llmUpdate }, agent: { update: m.agentUpdate } }),
}));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return { ...real, integrations: { ...real.integrations, retell: () => true } };
});
vi.mock("@/lib/data/clients", () => ({ getClient: async () => m.client }));
vi.mock("@/lib/plan-access", () => ({ planAccessFor: async () => ({ has: () => true }) }));

const { syncAgentPrompt } = await import("./agent-publish");

beforeEach(() => {
  m.agentUpdate.mockClear();
  m.llmUpdate.mockClear();
  m.client = {
    id: "c1",
    orgId: "o1",
    name: "Nick's Barbershop",
    industry: "barbershop",
    status: "live",
    trialEndsAt: null,
    retellLlmId: "llm_1",
    retellAgentId: "ag_1",
    timezone: "America/Los_Angeles",
    languages: "en",
    answeringMode: "all_calls",
    staffModeEnabled: false,
    recordingDisclosureEnabled: true,
    services: [],
    businessHours: [],
    knowledgeItems: [],
    providers: [],
    setupFlags: {},
  };
});

const lastAgentBody = () => m.agentUpdate.mock.calls.at(-1)![1] as Record<string, unknown>;

describe("syncAgentPrompt pushes the recording policy to the live agent", () => {
  it("recording notice ON → Retell stores everything", async () => {
    expect(await syncAgentPrompt("o1", "c1")).toBe(true);
    expect(lastAgentBody().data_storage_setting).toBe("everything");
  });

  it("recording notice OFF → Retell stops storing recordings (no silent recording)", async () => {
    m.client.recordingDisclosureEnabled = false;
    expect(await syncAgentPrompt("o1", "c1")).toBe(true);
    expect(lastAgentBody().data_storage_setting).toBe("basic_attributes_only");
  });

  it("also applies while the receptionist is paused", async () => {
    m.client.status = "paused";
    m.client.recordingDisclosureEnabled = false;
    await syncAgentPrompt("o1", "c1");
    expect(lastAgentBody().data_storage_setting).toBe("basic_attributes_only");
    expect(m.llmUpdate).toHaveBeenCalled();
  });
});
