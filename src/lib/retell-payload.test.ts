import { describe, expect, it } from "vitest";
import { slimRetellPayload } from "@/lib/retell-payload";
import { turnsForCall } from "@/lib/call-moment";

const fat = {
  event: "call_analyzed",
  call: {
    call_id: "c-1",
    disconnection_reason: "user_hangup",
    recording_url: "https://retell.example/huge-recording.wav",
    transcript: "Agent: hi\nUser: bye",
    call_analysis: { call_summary: "A long summary", custom_analysis_data: { foo: 1 } },
    call_cost: { combined_cost: 42, product_costs: [{ product: "everything", cost: 42 }] },
    latency: { e2e: { p50: 812, p90: 1400 }, llm: { p50: 400 } },
    transcript_object: [
      { role: "agent", content: "Thanks for calling.", words: [{ word: "Thanks", start: 0.4, end: 0.7 }, { word: "for", start: 0.7, end: 0.9 }] },
      { role: "user", content: "Hi there.", words: [{ word: "Hi", start: 3.1, end: 3.3 }] },
    ],
    metadata: { direction: "inbound", lots: "of unused junk" },
  },
};

describe("slimRetellPayload", () => {
  it("keeps only the fields the app actually reads and drops the rest", () => {
    const slim = slimRetellPayload(fat);
    expect(slim).toEqual({
      event: "call_analyzed",
      call: {
        call_id: "c-1",
        disconnection_reason: "user_hangup",
        latency: { e2e: { p50: 812 } },
        transcript_object: [
          { role: "agent", content: "Thanks for calling.", words: [{ start: 0.4 }] },
          { role: "user", content: "Hi there.", words: [{ start: 3.1 }] },
        ],
      },
    });
    const json = JSON.stringify(slim);
    expect(json).not.toContain("huge-recording");
    expect(json).not.toContain("call_summary");
    expect(json).not.toContain("combined_cost");
    expect(json).not.toContain("unused junk");
  });

  it("still supports timed transcript turns and disconnection reason after slimming", () => {
    const slim = slimRetellPayload(fat);
    const turns = turnsForCall({ transcript: "Agent: ignored\nUser: ignored", rawPayload: slim }, "Riley");
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ role: "agent", speaker: "Riley", startSec: 0.4 });
    expect((slim?.call as { disconnection_reason?: string }).disconnection_reason).toBe("user_hangup");
  });

  it("returns null for junk and keeps a bare event when there is no call object", () => {
    expect(slimRetellPayload(null)).toBeNull();
    expect(slimRetellPayload("nope")).toBeNull();
    expect(slimRetellPayload({ event: "call_inbound" })).toEqual({ event: "call_inbound", call: {} });
  });
});
