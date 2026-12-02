import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  createPhoneCall: vi.fn(async (..._a: unknown[]): Promise<{ call_id: string }> => ({
    call_id: "call_1",
  })),
  env: { MISSED_CALL_AI_CALLBACKS: false },
  retellConfigured: true,
  withinHours: true,
  hasPlan: true,
  client: null as Record<string, unknown> | null,
  lead: null as Record<string, unknown> | null,
  createReminder: vi.fn(async () => ({})),
  optedOut: false,
}));
vi.mock("@/lib/data/sms-optouts", () => ({ isOptedOut: async () => m.optedOut, normalizePhone: (p: string) => p }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/data/audit", () => ({ audit: vi.fn(async () => {}) }));
vi.mock("@/lib/auth-guard", () => ({
  requireClientEditor: async () => ({ ok: true, user: { id: "u1", orgId: "o1" } }),
}));
vi.mock("@/lib/data/clients", () => ({
  assertClientInOrg: async () => {},
  getClientByIdUnsafe: async () => m.client,
}));
vi.mock("@/lib/data/leads", () => ({
  getClientLead: async () => m.lead,
}));
vi.mock("@/lib/data/reminders", () => ({
  createReminder: m.createReminder,
}));
vi.mock("@/lib/retell", () => ({
  getRetellClient: () => ({ call: { createPhoneCall: m.createPhoneCall } }),
}));
vi.mock("@/lib/env", () => ({
  env: m.env,
  integrations: { retell: () => m.retellConfigured },
}));
vi.mock("@/lib/plan-access", () => ({
  planAccessFor: async () => ({ has: (feat: string) => feat === "outbound_ai_calls" && m.hasPlan }),
  UPGRADE_MESSAGES: {
    outbound_ai_calls: "Having the AI call leads back is a Pro feature. Upgrade to Pro and this button dials for you.",
  },
}));
vi.mock("@/lib/appointment-messages", () => ({
  withinTextingHours: () => m.withinHours,
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { revalidatePath } from "next/cache";
import { callLeadWithAiAction } from "./outbound";

const CLIENT_ID = "8d787138-bf6e-47a6-9e49-36ea6596cd7d";
const LEAD_ID = "lead_1";

function form(): FormData {
  const f = new FormData();
  f.set("clientId", CLIENT_ID);
  f.set("leadId", LEAD_ID);
  return f;
}

beforeEach(() => {
  m.createPhoneCall.mockClear();
  m.createReminder.mockClear();
  m.env.MISSED_CALL_AI_CALLBACKS = false;
  m.retellConfigured = true;
  m.withinHours = true;
  m.hasPlan = true;
  m.optedOut = false;
  m.lead = { id: LEAD_ID, phone: "(415) 555-0142", name: "Alex Rivera", service: "Consult", reason: null };
  m.client = {
    id: CLIENT_ID,
    name: "Lawyers for justice",
    agentName: "Riley",
    retellAgentId: "agent_247832e0068ae1b08fe5812956",
    retellPhoneNumber: "+12272382281",
    timezone: "America/Los_Angeles",
    recordingDisclosureEnabled: false,
    // Automatic missed-call callbacks stay off — the manual button must not
    // require this switch.
    missedCallAiCallbacksEnabled: false,
  };
  vi.mocked(revalidatePath).mockClear();
});

describe("callLeadWithAiAction", () => {
  it("refuses when the platform flag is off and never dials", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = false;
    const r = await callLeadWithAiAction({ ok: false }, form());
    expect(r).toEqual({ ok: false, error: "AI phone call-backs aren't available yet." });
    expect(m.createPhoneCall).not.toHaveBeenCalled();
    expect(m.createReminder).not.toHaveBeenCalled();
  });

  it("places the call when the platform flag is on", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = true;
    const r = await callLeadWithAiAction({ ok: false }, form());
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Calling/);
    const arg = m.createPhoneCall.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.from_number).toBe("+12272382281");
    expect(arg.to_number).toBe("+14155550142");
    expect(arg.override_agent_id).toBe("agent_247832e0068ae1b08fe5812956");
    expect(m.createReminder).toHaveBeenCalledOnce();
    expect(revalidatePath).toHaveBeenCalledWith("/portal/leads");
  });

  it("does not require the business's automatic missed-call callback switch", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = true;
    m.client!.missedCallAiCallbacksEnabled = false;
    const r = await callLeadWithAiAction({ ok: false }, form());
    expect(r.ok).toBe(true);
    expect(m.createPhoneCall).toHaveBeenCalledOnce();
  });

  it("never calls someone who opted out (STOP or a plain-language request)", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = true;
    m.optedOut = true;
    const r = await callLeadWithAiAction({ ok: false }, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/asked us to stop/);
    expect(m.createPhoneCall).not.toHaveBeenCalled();
    expect(m.createReminder).not.toHaveBeenCalled();
  });

  it("never calls a number on the business's blocked list", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = true;
    (m.client as Record<string, unknown>).setupFlags = { blockedNumbers: ["+14155550142"] };
    const r = await callLeadWithAiAction({ ok: false }, form());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/blocked list/);
    expect(m.createPhoneCall).not.toHaveBeenCalled();
  });

  it("opens with the AI disclosure", async () => {
    m.env.MISSED_CALL_AI_CALLBACKS = true;
    await callLeadWithAiAction({ ok: false }, form());
    const arg = m.createPhoneCall.mock.calls[0][0] as {
      agent_override: { retell_llm: { begin_message: string } };
    };
    expect(arg.agent_override.retell_llm.begin_message).toMatch(/AI assistant/);
  });
});
