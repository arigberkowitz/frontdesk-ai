import "server-only";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { callInsights, calls, leads, type Lead, type NewLead } from "@/db/schema";

export async function listLeads(clientId: string) {
  return db.query.leads.findMany({
    where: and(eq(leads.clientId, clientId), isNull(leads.deletedAt)),
    orderBy: [desc(leads.createdAt)],
  });
}

/** A single lead scoped to its client (portal-safe). */
export async function getClientLead(clientId: string, leadId: string) {
  return db.query.leads.findFirst({
    where: and(eq(leads.id, leadId), eq(leads.clientId, clientId), isNull(leads.deletedAt)),
  });
}

/** Update a lead's follow-up status (scoped to its client). */
export async function updateLeadStatus(
  clientId: string,
  leadId: string,
  status: Lead["status"],
): Promise<void> {
  await db
    .update(leads)
    .set({ status })
    .where(and(eq(leads.id, leadId), eq(leads.clientId, clientId), isNull(leads.deletedAt)));
}

export async function createLead(clientId: string, input: Omit<NewLead, "clientId" | "id">) {
  const [row] = await db.insert(leads).values({ ...input, clientId }).returning();
  if (!row) throw new Error("Failed to create lead");
  return row;
}

type LeadInput = Omit<NewLead, "clientId" | "id">;

/** A later take_message for the same caller within this window is the same message. */
const SAME_MESSAGE_WINDOW_MS = 15 * 60_000;

/** Fields that carry what the caller said; a blank new value never wipes an old one. */
const MERGEABLE = [
  "name",
  "phone",
  "reason",
  "message",
  "service",
  "urgency",
  "budget",
  "serviceAddress",
] as const;

/**
 * Save the message a caller leaves — once.
 *
 * The lead is written the moment the agent's take_message tool fires, on the
 * live call, so it never depends on anything arriving afterwards (Retell's
 * post-call summary can fail to come at all). It is idempotent: the model
 * sometimes calls the tool twice (to add a corrected number, say), and the
 * second call must refine the same lead, not file a duplicate:
 *
 *  - with a call, the key is (business, call);
 *  - without one (web chat, or a call row Retell hasn't reported yet), the same
 *    phone number within 15 minutes counts as the same message.
 *
 * A repeat updates the existing row — new non-empty values win, blanks never
 * erase — and reports `created: false` (`escalated` when it just became an
 * emergency). The check and the write share one
 * advisory lock so two simultaneous tool calls can't both insert.
 */
export async function upsertLeadForCall(
  clientId: string,
  input: LeadInput,
): Promise<{ lead: Lead; created: boolean; escalated: boolean }> {
  const lockKey = input.callId
    ? `lead:${clientId}:call:${input.callId}`
    : input.phone
      ? `lead:${clientId}:phone:${input.phone}`
      : null;

  return db.transaction(async (tx) => {
    if (lockKey) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);

    let existing: Lead | undefined;
    if (input.callId) {
      [existing] = await tx
        .select()
        .from(leads)
        .where(and(eq(leads.clientId, clientId), eq(leads.callId, input.callId), isNull(leads.deletedAt)))
        .orderBy(desc(leads.createdAt))
        .limit(1);
    } else if (input.phone) {
      [existing] = await tx
        .select()
        .from(leads)
        .where(
          and(
            eq(leads.clientId, clientId),
            eq(leads.phone, input.phone),
            isNull(leads.callId),
            isNull(leads.deletedAt),
            gte(leads.createdAt, new Date(Date.now() - SAME_MESSAGE_WINDOW_MS)),
          ),
        )
        .orderBy(desc(leads.createdAt))
        .limit(1);
    }

    if (existing) {
      const patch: Partial<NewLead> = {};
      for (const key of MERGEABLE) {
        const next = input[key];
        if (typeof next === "string" && next.trim() && next !== existing[key]) patch[key] = next;
      }
      // An emergency flag is never downgraded by a later, calmer call to the tool.
      if (patch.urgency && /^EMERGENCY/.test(existing.urgency ?? "") && !/^EMERGENCY/.test(patch.urgency)) {
        delete patch.urgency;
      }
      if (Object.keys(patch).length === 0) return { lead: existing, created: false, escalated: false };
      const [row] = await tx.update(leads).set(patch).where(eq(leads.id, existing.id)).returning();
      // Newly flagged an emergency on a repeat call to the tool: the owner must hear.
      const escalated = !/^EMERGENCY/.test(existing.urgency ?? "") && /^EMERGENCY/.test(patch.urgency ?? "");
      return { lead: row ?? existing, created: false, escalated };
    }

    const [row] = await tx.insert(leads).values({ ...input, clientId }).returning();
    if (!row) throw new Error("Failed to create lead");
    return { lead: row, created: true, escalated: false };
  });
}

/**
 * Once the post-call analysis lands, fill the gaps in the lead taken on the
 * live call — only the gaps. What the caller said to the tool is never
 * overwritten; a lead that was saved with a name but no reason gets the call
 * summary's reason, and so on. No lead for the call, or nothing missing: no-op.
 */
export async function fillLeadGapsFromCall(callId: string): Promise<boolean> {
  const [lead] = await db
    .select()
    .from(leads)
    .where(and(eq(leads.callId, callId), isNull(leads.deletedAt)))
    .orderBy(desc(leads.createdAt))
    .limit(1);
  if (!lead) return false;
  if (lead.name && lead.reason && lead.service) return false;

  const [[call], [insight]] = await Promise.all([
    db.select({ summary: calls.summary }).from(calls).where(eq(calls.id, callId)).limit(1),
    db.select({ entities: callInsights.entities }).from(callInsights).where(eq(callInsights.callId, callId)).limit(1),
  ]);
  const e = (insight?.entities ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : null);
  const patch: Partial<NewLead> = {};
  if (!lead.name && str(e.name)) patch.name = str(e.name);
  if (!lead.service && str(e.service)) patch.service = str(e.service);
  if (!lead.reason && str(call?.summary)) patch.reason = str(call?.summary);
  if (Object.keys(patch).length === 0) return false;
  await db.update(leads).set(patch).where(eq(leads.id, lead.id));
  return true;
}
