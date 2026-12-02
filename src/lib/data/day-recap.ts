import "server-only";
import { and, desc, eq, gte, isNull, lt, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { appointments, calls, leads, notifications, services } from "@/db/schema";
import {
  DAY_RECAP_KIND,
  MAX_RECAP_CALLBACKS,
  rankCallbacks,
  type DayRecapFacts,
  type RecapCallback,
} from "@/lib/day-recap";
import type { BriefingWindow } from "@/lib/daily-briefing";
import { isUrgentText } from "@/lib/daily-briefing";
import { logger } from "@/lib/logger";

/**
 * Data for the end-of-day owner text. Every query is scoped by client_id and
 * by the business's own calendar day. Dedupe lives in `notifications`
 * (type digest_daily, payload.kind `day_recap_text`, payload.dayKey) — the same
 * pattern as the morning texts — so this needs no migration.
 */

/** How far back an unanswered message still counts as "needs a call back". */
export const OPEN_MESSAGE_DAYS = 7;

/**
 * Today's numbers. Returns null (= send nothing) if any query fails: the
 * feature must never text an owner a half-built recap.
 */
export async function getDayRecapFacts(
  client: { id: string },
  w: BriefingWindow,
): Promise<DayRecapFacts | null> {
  try {
    const [c] = await db
      .select({
        calls: sql<number>`count(*) filter (where ${calls.outcome} is distinct from 'spam')::int`,
      })
      .from(calls)
      .where(
        and(
          eq(calls.clientId, client.id),
          isNull(calls.deletedAt),
          eq(calls.direction, "inbound"),
          gte(calls.startAt, w.todayStart),
          lt(calls.startAt, w.tomorrowStart),
        ),
      );

    // Bookings MADE today (by phone, chat or text), not appointments scheduled for today.
    const bookedRows = await db
      .select({
        priceCents: services.priceCents,
        priceFrom: services.priceFrom,
      })
      .from(appointments)
      .leftJoin(services, eq(appointments.serviceId, services.id))
      .where(
        and(
          eq(appointments.clientId, client.id),
          isNull(appointments.deletedAt),
          ne(appointments.status, "cancelled"),
          ne(appointments.status, "no_show"),
          gte(appointments.createdAt, w.todayStart),
          lt(appointments.createdAt, w.tomorrowStart),
        ),
      );
    let value = 0;
    let unpriced = 0;
    for (const r of bookedRows) {
      // "Starts at" prices are a floor, not what was charged: not a real value.
      if (r.priceCents && r.priceCents > 0 && !r.priceFrom) value += r.priceCents;
      else unpriced++;
    }

    const open = await db
      .select({
        id: leads.id,
        name: leads.name,
        phone: leads.phone,
        reason: leads.reason,
        message: leads.message,
        urgency: leads.urgency,
        createdAt: leads.createdAt,
      })
      .from(leads)
      .where(
        and(
          eq(leads.clientId, client.id),
          isNull(leads.deletedAt),
          eq(leads.status, "new"),
          isNull(leads.lastReplyAt),
          gte(leads.createdAt, new Date(w.todayStart.getTime() - OPEN_MESSAGE_DAYS * 86_400_000)),
          lt(leads.createdAt, w.tomorrowStart),
        ),
      )
      .orderBy(desc(leads.createdAt))
      .limit(50);

    const ranked = rankCallbacks(
      open.map(
        (l): RecapCallback => ({
          leadId: l.id,
          name: l.name,
          phone: l.phone,
          reason: l.reason ?? l.message,
          urgent: isUrgentText(l.urgency, l.reason, l.message),
          createdAt: l.createdAt,
        }),
      ),
    );

    return {
      calls: c?.calls ?? 0,
      booked: bookedRows.length,
      bookedValueCents: value > 0 ? value : null,
      unpricedBookings: unpriced,
      callbackCount: ranked.length,
      callbacks: ranked.slice(0, MAX_RECAP_CALLBACKS),
    };
  } catch (err) {
    logger.warn("day_recap.query_failed", {
      clientId: client.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Claim this business's text for `dayKey`. Null = already sent (or being sent) today. */
export async function claimDayRecap(
  clientId: string,
  dayKey: string,
  recipient: string,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`day-recap:${clientId}:${dayKey}`}))`);
    const existing = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.clientId, clientId),
          sql`${notifications.payload}->>'kind' = ${DAY_RECAP_KIND}`,
          sql`${notifications.payload}->>'dayKey' = ${dayKey}`,
          ne(notifications.status, "failed"),
          sql`coalesce(${notifications.payload}->>'skipped', 'false') <> 'true'`,
        ),
      )
      .limit(1);
    if (existing.length > 0) return null;
    const [row] = await tx
      .insert(notifications)
      .values({
        clientId,
        type: "digest_daily",
        channel: "sms",
        recipient,
        payload: { kind: DAY_RECAP_KIND, dayKey, claimedAt: new Date().toISOString() },
        status: "queued",
      })
      .returning({ id: notifications.id });
    return row?.id ?? null;
  });
}

export async function finishDayRecap(
  id: string,
  outcome: {
    status: "sent" | "failed" | "skipped";
    dayKey: string;
    body: string;
    recipients: string[];
    error?: string | null;
  },
): Promise<void> {
  await db
    .update(notifications)
    .set({
      status: outcome.status === "sent" ? "sent" : outcome.status === "failed" ? "failed" : "queued",
      sentAt: outcome.status === "sent" ? new Date() : null,
      payload: {
        kind: DAY_RECAP_KIND,
        dayKey: outcome.dayKey,
        body: outcome.body,
        recipients: outcome.recipients,
        skipped: outcome.status === "skipped",
        error: outcome.error ?? null,
      },
    })
    .where(eq(notifications.id, id));
}
