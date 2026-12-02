import "server-only";
import { and, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { calls, leads, notifications } from "@/db/schema";
import { getClientByIdUnsafe } from "@/lib/data/clients";
import { sendCallRecap } from "@/lib/call-recap-send";
import { CALL_RECAP_KIND } from "@/lib/call-recap";
import { logger } from "@/lib/logger";

/**
 * The safety net under "I'll pass your message along".
 *
 * On a phone call the owner's alert for a message is deliberately held back for
 * the call recap, which is sent when Retell's post-call analysis arrives
 * (`call_analyzed`). The message itself is saved immediately, on the live call.
 * But if that analysis webhook never comes — Retell fails to analyse, a
 * delivery is lost — nobody would ever be told: the caller was promised a
 * callback and the business doesn't know they called.
 *
 * Every hour this finds inbound-call messages saved more than 30 minutes ago
 * for which no recap was ever sent, and sends the recap now. Without the
 * analysis it has no summary or suggested reply, but it carries what the caller
 * actually said to the agent. `sendCallRecap` is claim-once per call, so a late
 * analysis arriving afterwards finds the recap already sent and does nothing.
 */
export const MESSAGE_FALLBACK_AFTER_MS = 30 * 60_000;
const LOOKBACK_MS = 48 * 3_600_000;

export async function sendMissingMessageRecaps(
  now: Date = new Date(),
  limit = 50,
): Promise<{ checked: number; sent: number; skipped: number; failed: number }> {
  const rows = await db
    .select({ callId: leads.callId, clientId: leads.clientId })
    .from(leads)
    .innerJoin(calls, eq(calls.id, leads.callId))
    .where(
      and(
        isNull(leads.deletedAt),
        eq(calls.direction, "inbound"),
        sql`coalesce(${calls.outcome}::text, '') <> 'spam'`,
        lt(leads.createdAt, new Date(now.getTime() - MESSAGE_FALLBACK_AFTER_MS)),
        gte(leads.createdAt, new Date(now.getTime() - LOOKBACK_MS)),
        sql`not exists (
          select 1 from ${notifications} n
          where n.client_id = ${leads.clientId}
            and n.payload->>'kind' = ${CALL_RECAP_KIND}
            and n.payload->>'callId' = ${leads.callId}::text
            and n.status <> 'failed'
        )`,
      ),
    )
    .groupBy(leads.callId, leads.clientId)
    .limit(limit);

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    if (!row.callId) continue;
    try {
      const client = await getClientByIdUnsafe(row.clientId);
      if (!client) {
        skipped++;
        continue;
      }
      const result = await sendCallRecap(client, row.callId, { kind: "message", problems: [] });
      if (result.status === "sent") sent++;
      else if (result.status === "error") failed++;
      else skipped++;
      logger.warn("message_fallback.recap_sent_without_analysis", {
        clientId: row.clientId,
        callId: row.callId,
        status: result.status,
      });
    } catch (err) {
      failed++;
      logger.error("message_fallback.failed", {
        clientId: row.clientId,
        callId: row.callId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { checked: rows.length, sent, skipped, failed };
}
