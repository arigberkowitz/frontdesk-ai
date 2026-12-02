import { describe, expect, it } from "vitest";
import { agentRecordingSettings, stripRecording } from "./recording-policy";

describe("agentRecordingSettings", () => {
  it("stores everything while the recording notice is on", () => {
    expect(agentRecordingSettings(true)).toEqual({ data_storage_setting: "everything" });
  });

  it("stops Retell keeping recordings the moment the notice is turned off", () => {
    expect(agentRecordingSettings(false)).toEqual({ data_storage_setting: "basic_attributes_only" });
  });

  it("restores storage when the notice is turned back on, and defaults to the old behaviour when unknown", () => {
    expect(agentRecordingSettings(true).data_storage_setting).toBe("everything");
    expect(agentRecordingSettings(undefined).data_storage_setting).toBe("everything");
    expect(agentRecordingSettings(null).data_storage_setting).toBe("everything");
  });
});

describe("stripRecording", () => {
  it("nulls every recording url in a Retell webhook payload without touching the rest or the input", () => {
    const payload = {
      event: "call_analyzed",
      call: {
        call_id: "c1",
        transcript: "hi",
        recording_url: "https://r/a.wav",
        recording_multi_channel_url: "https://r/b.wav",
        scrubbed_recording_url: "https://r/c.wav",
      },
    };
    const out = stripRecording(payload);
    expect(out.call).toEqual({
      call_id: "c1",
      transcript: "hi",
      recording_url: null,
      recording_multi_channel_url: null,
      scrubbed_recording_url: null,
    });
    expect(payload.call.recording_url).toBe("https://r/a.wav");
  });

  it("passes non-objects through", () => {
    expect(stripRecording(null)).toBeNull();
    expect(stripRecording("x")).toBe("x");
  });
});
