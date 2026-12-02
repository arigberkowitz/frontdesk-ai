import { beforeEach, describe, expect, it, vi } from "vitest";

/** A message left on a call must reach the owner even if Retell's analysis never arrives. */

let rows: Array<{ callId: string | null; clientId: string }> = [];
vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ groupBy: () => ({ limit: async () => rows }) }) }),
      }),
    }),
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const getClient = vi.fn(async (id: string) => ({ id, name: "Acme" }) as Record<string, unknown> | null);
vi.mock("@/lib/data/clients", () => ({ getClientByIdUnsafe: (id: string) => getClient(id) }));
const sendCallRecap = vi.fn(async (..._a: unknown[]) => ({ status: "sent", email: 1, sms: 1, failed: 0 }) as { status: string });
vi.mock("@/lib/call-recap-send", () => ({ sendCallRecap: (...a: unknown[]) => sendCallRecap(...a) }));

const { sendMissingMessageRecaps, MESSAGE_FALLBACK_AFTER_MS } = await import("@/lib/message-fallback");

beforeEach(() => {
  rows = [];
  sendCallRecap.mockClear().mockResolvedValue({ status: "sent" });
  getClient.mockClear();
});

describe("sendMissingMessageRecaps", () => {
  it("sends the recap for each message whose call never got one", async () => {
    rows = [
      { callId: "call-1", clientId: "c1" },
      { callId: "call-2", clientId: "c2" },
    ];
    const r = await sendMissingMessageRecaps();
    expect(r).toEqual({ checked: 2, sent: 2, skipped: 0, failed: 0 });
    expect(sendCallRecap).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }), "call-1", { kind: "message", problems: [] });
  });

  it("a recap already sent in the meantime is a no-op, not a second alert", async () => {
    rows = [{ callId: "call-1", clientId: "c1" }];
    sendCallRecap.mockResolvedValue({ status: "duplicate" });
    expect(await sendMissingMessageRecaps()).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
  });

  it("one failure doesn't stop the rest", async () => {
    rows = [
      { callId: "call-1", clientId: "c1" },
      { callId: "call-2", clientId: "c2" },
    ];
    sendCallRecap.mockRejectedValueOnce(new Error("boom"));
    expect(await sendMissingMessageRecaps()).toMatchObject({ sent: 1, failed: 1 });
  });

  it("skips a business that no longer exists, and waits long enough for a normal analysis to land first", async () => {
    rows = [{ callId: "call-1", clientId: "gone" }];
    getClient.mockResolvedValueOnce(null);
    expect(await sendMissingMessageRecaps()).toMatchObject({ sent: 0, skipped: 1 });
    expect(MESSAGE_FALLBACK_AFTER_MS).toBeGreaterThanOrEqual(15 * 60_000);
  });

  it("nothing pending: nothing sent", async () => {
    expect(await sendMissingMessageRecaps()).toEqual({ checked: 0, sent: 0, skipped: 0, failed: 0 });
  });
});
