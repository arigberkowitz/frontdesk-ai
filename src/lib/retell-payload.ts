/**
 * The subset of a Retell webhook we actually read later.
 *
 * Until this existed, every call webhook was saved twice in full: once on
 * `calls.raw_payload` and once on `webhook_events.payload`. Those blobs include
 * recordings, analysis, cost breakdowns, and per-word timings — and for live
 * accounts nothing ever deleted them. The app only reads three things out of
 * the raw call object: disconnection reason, end-to-end latency, and timed
 * transcript turns (with a fallback to the plain `transcript` column).
 *
 * This helper keeps just those fields so we can stop storing the rest, and so
 * the retention job can later drop even this slim copy without losing the
 * structured transcript, summary, or recording pointer.
 */

export interface SlimRetellPayload {
  event?: string;
  call: {
    call_id?: string;
    disconnection_reason?: string;
    latency?: { e2e?: { p50?: number } };
    transcript_object?: Array<{
      role?: string;
      content?: string;
      words?: Array<{ start?: number }>;
    }>;
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function slimTurns(raw: unknown): SlimRetellPayload["call"]["transcript_object"] {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const turns: NonNullable<SlimRetellPayload["call"]["transcript_object"]> = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const content = typeof rec.content === "string" ? rec.content : undefined;
    const role = typeof rec.role === "string" ? rec.role : undefined;
    let words: Array<{ start?: number }> | undefined;
    if (Array.isArray(rec.words)) {
      const first = rec.words.find((w) => {
        const wr = asRecord(w);
        return wr && typeof wr.start === "number";
      });
      const start = asRecord(first)?.start;
      if (typeof start === "number") words = [{ start }];
    }
    if (role || content || words) turns.push({ role, content, words });
  }
  return turns.length ? turns : undefined;
}

function slimLatency(raw: unknown): SlimRetellPayload["call"]["latency"] | undefined {
  const rec = asRecord(raw);
  const e2e = asRecord(rec?.e2e);
  const p50 = e2e?.p50;
  if (typeof p50 !== "number" || !Number.isFinite(p50) || p50 <= 0) return undefined;
  return { e2e: { p50 } };
}

/** Drop everything the app never reads from a Retell webhook payload. */
export function slimRetellPayload(payload: unknown): SlimRetellPayload | null {
  const root = asRecord(payload);
  if (!root) return null;
  const call = asRecord(root.call);
  if (!call) {
    return typeof root.event === "string" ? { event: root.event, call: {} } : null;
  }
  const slimCall: SlimRetellPayload["call"] = {};
  if (typeof call.call_id === "string") slimCall.call_id = call.call_id;
  if (typeof call.disconnection_reason === "string") {
    slimCall.disconnection_reason = call.disconnection_reason;
  }
  const latency = slimLatency(call.latency);
  if (latency) slimCall.latency = latency;
  const turns = slimTurns(call.transcript_object);
  if (turns) slimCall.transcript_object = turns;
  return {
    ...(typeof root.event === "string" ? { event: root.event } : {}),
    call: slimCall,
  };
}
