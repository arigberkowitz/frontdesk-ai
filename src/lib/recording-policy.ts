/**
 * Recording policy for the agent, pushed on every provision AND every sync.
 *
 * Retell records every call unless told otherwise, and the only agent-level
 * switch is `data_storage_setting`. California (and about a dozen other states)
 * require every party's consent to record, and the spoken "this call may be
 * recorded" notice IS that consent. So when the business turns the notice
 * off, the agent must stop retaining recordings too — otherwise the owner
 * believes they opted out of recording and calls keep being recorded
 * silently.
 *
 * - notice ON:  "everything" (transcripts + recordings stored, as always).
 * - notice OFF: "basic_attributes_only": Retell keeps metadata only, with no
 *   recordings, transcripts or logs. Our webhook still receives the transcript
 *   and analysis (Retell deletes its raw copies ~10 minutes after post-call
 *   processing), so the call log, summaries, leads and bookings are
 *   unaffected; what goes away is the stored audio (see stripRecording).
 */
export function agentRecordingSettings(
  recordingNoticeOn: boolean | null | undefined,
): { data_storage_setting: "everything" | "basic_attributes_only" } {
  return { data_storage_setting: recordingNoticeOn === false ? "basic_attributes_only" : "everything" };
}

/** Drop the recording URLs from a Retell webhook payload for a business that has the recording notice off. */
export function stripRecording<T>(payload: T): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const clone = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  const scrub = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    const o = obj as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (/^(scrubbed_)?recording(_multi_channel)?_url$/.test(k)) o[k] = null;
    }
  };
  scrub(clone);
  scrub(clone.call);
  return clone as T;
}
