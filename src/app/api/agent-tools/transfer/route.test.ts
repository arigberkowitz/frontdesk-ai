import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.fn();
const afterHours = vi.fn(() => false);
vi.mock("@/lib/agent-tools-auth", () => ({
  authorizeAgentTool: () => auth(),
}));
vi.mock("@/lib/hours-util", () => ({ isAfterHours: () => afterHours() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { POST } = await import("./route");

beforeEach(() => {
  auth.mockReset();
  afterHours.mockReturnValue(false);
});

describe("transfer agent tool", () => {
  it("never tells the model to say 'connecting you' — this tool cannot move a call", async () => {
    auth.mockResolvedValue({
      ok: true,
      client: {
        id: "c1",
        setupFlags: { handoffMode: "always" },
        escalationNumber: "+14155550100",
        timezone: "UTC",
        businessHours: [],
      },
    });
    const res = await POST(new Request("https://app.test/api/agent-tools/transfer", { method: "POST" }));
    const body = await res.json();
    expect(body.transfer).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/connect(ing)? you/i);
    expect(body.message).toMatch(/take a message/i);
  });

  it("refuses after-hours in open_hours mode and still does not promise a transfer", async () => {
    afterHours.mockReturnValue(true);
    auth.mockResolvedValue({
      ok: true,
      client: {
        id: "c1",
        setupFlags: { handoffMode: "open_hours" },
        escalationNumber: "+14155550100",
        timezone: "UTC",
        businessHours: [],
      },
    });
    const res = await POST(new Request("https://app.test/api/agent-tools/transfer", { method: "POST" }));
    const body = await res.json();
    expect(body.transfer).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(/connect(ing)? you/i);
  });
});
