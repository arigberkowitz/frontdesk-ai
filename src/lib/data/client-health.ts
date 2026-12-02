import "server-only";
import { inArray, max } from "drizzle-orm";
import { db } from "@/db";
import { calls, subscriptions, type Client } from "@/db/schema";
import { PLANS, type PlanKey } from "@/config/plans";
import { getBookingProviderForClient } from "@/lib/booking";
import { clientHealth, type ClientHealth } from "@/lib/client-health";
import { countedMinutesSince } from "@/lib/minute-cap-run";
import { periodStart } from "@/lib/minutes";
import { logger } from "@/lib/logger";

/**
 * Health cells for each client, for the operator's client list. Fail-soft per
 * client: one broken row (an unreadable calendar secret, a slow query) leaves
 * that row without health rather than breaking the whole list.
 */
export async function getClientHealthMap(rows: Client[], now = new Date()): Promise<Map<string, ClientHealth>> {
  const out = new Map<string, ClientHealth>();
  if (rows.length === 0) return out;
  const ids = rows.map((c) => c.id);

  const [lastCalls, subs] = await Promise.all([
    db
      .select({ clientId: calls.clientId, last: max(calls.startAt) })
      .from(calls)
      .where(inArray(calls.clientId, ids))
      .groupBy(calls.clientId),
    db
      .select({
        clientId: subscriptions.clientId,
        plan: subscriptions.plan,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(inArray(subscriptions.clientId, ids)),
  ]);
  const lastByClient = new Map(lastCalls.map((r) => [r.clientId, r.last]));
  const subByClient = new Map(subs.map((s) => [s.clientId, s]));

  await Promise.all(
    rows.map(async (c) => {
      try {
        const sub = subByClient.get(c.id);
        const planKey =
          sub?.plan && (sub.status === "active" || sub.status === "trialing") && sub.plan in PLANS
            ? (sub.plan as PlanKey)
            : null;
        const included = planKey ? PLANS[planKey].includedMinutes : null;
        // Only worth counting for a business that has had calls.
        const lastCallAt = lastByClient.get(c.id) ?? null;
        const used = lastCallAt
          ? await countedMinutesSince(c.id, periodStart(planKey ? (sub?.currentPeriodEnd ?? null) : null, now), c.setupFlags?.blockedNumbers ?? [])
          : 0;
        let calendarConnected = false;
        try {
          calendarConnected = getBookingProviderForClient(c).isConfigured();
        } catch {
          calendarConnected = false;
        }
        out.set(
          c.id,
          clientHealth({
            status: c.status,
            hasNumber: Boolean(c.retellPhoneNumber),
            lastCallAt,
            calendarConnected,
            forwardingVerifiedAt: c.setupFlags?.forwardingVerifiedAt,
            forwardingDone: Boolean(c.setupFlags?.forwardingDone),
            usedMinutes: used,
            includedMinutes: included,
            now,
          }),
        );
      } catch (err) {
        logger.warn("client_health.failed", { clientId: c.id, error: err });
      }
    }),
  );
  return out;
}
