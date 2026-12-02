import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Retell's inbound webhook ("call_inbound"): sent while the phone rings. A
 * reject hangs up before any agent starts; everything else — including any
 * error or a slow answer — lets the call through to the AI.
 */

const after = vi.fn((fn: () => unknown) => void fn());
vi.mock("next/server", () => ({ after: (fn: () => unknown) => after(fn) }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
let signatureOk = true;
vi.mock("@/lib/retell", () => ({ verifyRetellSignature: () => signatureOk }));
const recordWebhookEvent = vi.fn(async () => ({ isNew: true }));
vi.mock("@/lib/data/webhook-events", () => ({
  recordWebhookEvent,
  markWebhookProcessed: async () => {},
  deleteWebhookEvent: async () => {},
}));
vi.mock("@/lib/data/clients", () => ({ getClientByRetellAgentId: async () => null }));
vi.mock("@/lib/data/calls", () => ({ upsertCallByRetellId: async () => null }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/agents/extract", () => ({ extractCallInsights: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifyOwnerCallProblem: vi.fn() }));
vi.mock("@/lib/call-recap-send", () => ({ sendCallRecap: vi.fn() }));
vi.mock("@/lib/hours-util", () => ({ isAfterHours: () => false }));
vi.mock("@/lib/webhooks-emit", () => ({ emitWebhook: vi.fn() }));
const screenInboundCall = vi.fn();
const recordTurnedAway = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@/lib/data/inbound-screen", () => ({
  screenInboundCall: (i: unknown) => screenInboundCall(i),
  recordTurnedAway: (...a: unknown[]) => recordTurnedAway(...a),
}));

const returningVars = vi.fn();
vi.mock("@/lib/data/callers", () => ({
  getReturningCallerVariables: (...a: unknown[]) => returningVars(...a),
}));

const { POST, INBOUND_SCREEN_TIMEOUT_MS } = await import("./route");

const inbound = () =>
  new Request("https://app.test/api/webhooks/retell", {
    method: "POST",
    body: JSON.stringify({
      event: "call_inbound",
      call_inbound: { call_id: "call_1", agent_id: "agent_1", from_number: "+14155550134", to_number: "+14155550000" },
    }),
  });

beforeEach(() => {
  signatureOk = true;
  screenInboundCall.mockReset();
  recordWebhookEvent.mockClear();
  recordTurnedAway.mockReset();
  returningVars.mockReset();
  returningVars.mockResolvedValue(null);
  after.mockClear();
});

describe("call_inbound", () => {
  it("rejects with only { reject: true } when the screen says so", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: true, reason: "blocked" } });
    const res = await POST(inbound());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ call_inbound: { reject: true } });
    expect(screenInboundCall).toHaveBeenCalledWith({
      agentId: "agent_1",
      toNumber: "+14155550000",
      fromNumber: "+14155550134",
    });
  });

  it("lets everyone else through with an empty answer (the number's own agent picks up)", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: {} });
  });

  it("fails open: a database error lets the call through", async () => {
    screenInboundCall.mockRejectedValue(new Error("db down"));
    const res = await POST(inbound());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ call_inbound: {} });
  });

  it("fails open: a slow screen lets the call through well inside Retell's 10s", async () => {
    vi.useFakeTimers();
    try {
      screenInboundCall.mockReturnValue(new Promise(() => {}));
      const pending = POST(inbound());
      await vi.advanceTimersByTimeAsync(INBOUND_SCREEN_TIMEOUT_MS);
      expect(await (await pending).json()).toEqual({ call_inbound: {} });
      expect(INBOUND_SCREEN_TIMEOUT_MS).toBeLessThan(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is not written to the webhook ledger (no call exists yet; retries recompute the same answer)", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: true, reason: "repeat_spam" } });
    await POST(inbound());
    await POST(inbound());
    expect(recordWebhookEvent).not.toHaveBeenCalled();
    expect(screenInboundCall).toHaveBeenCalledTimes(2);
  });

  it("notes a turned-away call for the owner after answering (they aren't in the call log)", async () => {
    screenInboundCall.mockResolvedValue({
      clientId: "c1",
      screen: { reject: true, reason: "repeat_spam" },
    });
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: { reject: true } });
    expect(after).toHaveBeenCalledTimes(1);
    expect(recordTurnedAway).toHaveBeenCalledWith("c1", {
      phone: "4155550134",
      reason: "repeat_spam",
      callId: "call_1",
    });
  });

  it("still rejects when noting it fails, and notes nothing for answered calls", async () => {
    screenInboundCall.mockResolvedValue({
      clientId: "c1",
      screen: { reject: true, reason: "blocked" },
    });
    recordTurnedAway.mockRejectedValue(new Error("db down"));
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: { reject: true } });
    after.mockImplementationOnce(() => {
      throw new Error("no request scope");
    });
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: { reject: true } });

    recordTurnedAway.mockClear();
    screenInboundCall.mockResolvedValue({
      clientId: "c1",
      screen: { reject: false, reason: null },
    });
    await POST(inbound());
    expect(recordTurnedAway).not.toHaveBeenCalled();
  });

  it("an unsigned request is refused, so it can never reject a call", async () => {
    signatureOk = false;
    expect((await POST(inbound())).status).toBe(401);
    expect(screenInboundCall).not.toHaveBeenCalled();
  });
});

describe("call_inbound: returning-caller recognition", () => {
  const known = {
    returning_caller: "yes",
    caller_context: "Name on file: Sam. Next appointment: Tuesday at 2:00 PM (Drain cleaning).",
  };

  it("hands Retell the returning-caller variables for a call it is answering", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
    returningVars.mockResolvedValue(known);
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: { dynamic_variables: known } });
    // Looked up for THIS business and THIS caller ID only.
    expect(returningVars).toHaveBeenCalledWith("c1", "+14155550134");
  });

  it("every dynamic variable is a string (Retell validates the whole answer)", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
    returningVars.mockResolvedValue(known);
    const body = (await (await POST(inbound())).json()) as { call_inbound: { dynamic_variables: Record<string, unknown> } };
    for (const v of Object.values(body.call_inbound.dynamic_variables)) expect(typeof v).toBe("string");
  });

  it("a rejected call is answered with ONLY { reject: true } and never looks anyone up", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: true, reason: "blocked" } });
    returningVars.mockResolvedValue(known);
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: { reject: true } });
    expect(returningVars).not.toHaveBeenCalled();
  });

  it("a new caller, or an unknown business, gets the plain empty answer", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
    returningVars.mockResolvedValue(null);
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: {} });
    screenInboundCall.mockResolvedValue({ clientId: null, screen: { reject: false, reason: null } });
    returningVars.mockResolvedValue(known);
    expect(await (await POST(inbound())).json()).toEqual({ call_inbound: {} });
    expect(returningVars).toHaveBeenCalledTimes(1);
  });

  it("fails open: a lookup error means no recognition, never a dropped call", async () => {
    screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
    returningVars.mockRejectedValue(new Error("db down"));
    const res = await POST(inbound());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ call_inbound: {} });
  });

  it("fails open: a slow lookup lets the call through inside Retell's 10s", async () => {
    vi.useFakeTimers();
    try {
      screenInboundCall.mockResolvedValue({ clientId: "c1", screen: { reject: false, reason: null } });
      returningVars.mockReturnValue(new Promise(() => {}));
      const pending = POST(inbound());
      await vi.advanceTimersByTimeAsync(INBOUND_SCREEN_TIMEOUT_MS);
      expect(await (await pending).json()).toEqual({ call_inbound: {} });
    } finally {
      vi.useRealTimers();
    }
  });
});
