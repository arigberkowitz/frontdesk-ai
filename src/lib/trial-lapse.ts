import "server-only";
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients, subscriptions } from "@/db/schema";
import { getRetellClient } from "@/lib/retell";
import { notifier } from "@/lib/notifier";
import { env, integrations } from "@/lib/env";
import { formatPhone } from "@/lib/format";
import { logger } from "@/lib/logger";
import { questionsLine, questionsLineHtml } from "@/lib/lifecycle";
import { LAPSE_GRACE_DAYS } from "@/lib/billing-hold";

/**
 * A free trial that ends unpaid gives its phone number back.
 *
 * Every activated business holds a real number, and the vendor bills for it
 * monthly whether or not anyone ever picks a plan. Signups are free and
 * instant now, so without this a hundred people trying the product is a
 * hundred numbers on the operator's card forever.
 *
 * Grace: three days past the trial's end. The Overview banner has counted
 * down for a week, and the number is the one thing worth a short pause —
 * releasing it at midnight on day 14 would punish the owner who meant to
 * pay on day 15. After release the business is paused (nothing answers), the
 * owner gets one email, and choosing a plan later activates a fresh number.
 */
export { LAPSE_GRACE_DAYS };

export interface TrialLapseResult {
  released: number;
  failed: number;
}

export async function runTrialLapse(now = new Date()): Promise<TrialLapseResult> {
  const cutoff = new Date(now.getTime() - LAPSE_GRACE_DAYS * 24 * 60 * 60 * 1000);

  const columns = {
    id: clients.id,
    name: clients.name,
    ownerEmail: clients.ownerEmail,
    phone: clients.retellPhoneNumber,
    setupFlags: clients.setupFlags,
    subStatus: subscriptions.status,
  };
  // Trial ended past the grace, still holding a number, not comped, and no
  // subscription that's active or in a Stripe trial.
  const trialRows = await db
    .select(columns)
    .from(clients)
    .leftJoin(subscriptions, eq(subscriptions.clientId, clients.id))
    .where(
      and(
        isNull(clients.deletedAt),
        eq(clients.status, "trial"),
        isNotNull(clients.trialEndsAt),
        lt(clients.trialEndsAt, cutoff),
        isNotNull(clients.retellPhoneNumber),
        sql`coalesce(${subscriptions.status}::text, '') not in ('active', 'trialing')`,
      ),
    );
  // A Stripe free trial (card saved, so it got its number and went "live")
  // that ended without a single payment: the card failed and Stripe canceled
  // the subscription. Same rule as a no-card trial — the number goes after the
  // grace. A business that ever paid keeps its number on the billing hold.
  const cardTrialRows = await db
    .select(columns)
    .from(clients)
    .innerJoin(subscriptions, eq(subscriptions.clientId, clients.id))
    .where(
      and(
        isNull(clients.deletedAt),
        eq(clients.status, "live"),
        isNotNull(clients.retellPhoneNumber),
        eq(subscriptions.status, "canceled"),
        isNull(subscriptions.firstPaidAt),
        isNotNull(subscriptions.currentPeriodEnd),
        lt(subscriptions.currentPeriodEnd, cutoff),
      ),
    );
  const rows = [...trialRows, ...cardTrialRows];

  let released = 0;
  let failed = 0;
  for (const c of rows) {
    if (c.setupFlags?.comped) continue;
    const phone = c.phone!;
    try {
      if (integrations.retell()) {
        try {
          await getRetellClient().phoneNumber.delete(phone);
        } catch (err) {
          // Already gone at the vendor is the same outcome as released.
          const msg = err instanceof Error ? err.message : String(err);
          if (!/404|not found/i.test(msg)) throw err;
        }
      }
      await db
        .update(clients)
        .set({
          retellPhoneNumber: null,
          status: "paused",
          // Marks this pause as the lapse's, so paying turns it back on
          // (plan-sync.ts) — an owner's own pause is never undone that way.
          // releasedNumber outlives paying (which clears trialLapsedAt), so the
          // new number can be announced as new — see forwarding-change.ts.
          setupFlags: sql`jsonb_set(jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{trialLapsedAt}', to_jsonb(${now.toISOString()}::text)), '{releasedNumber}', to_jsonb(${phone}::text))`,
        })
        .where(eq(clients.id, c.id));
      released += 1;
      logger.info("trial.lapsed.number_released", { clientId: c.id, phone });

      const to = c.ownerEmail?.trim();
      if (to && integrations.resend()) {
        const help = `${env.APP_URL.replace(/\/$/, "")}/portal/settings/help`;
        const plans = `${env.APP_URL.replace(/\/$/, "")}/portal/guidelines#plans`;
        await notifier.sendEmail({
          to,
          subject: `Your free trial of FrontDesk AI has ended`,
          text:
            `Hi — your free trial for ${c.name} ended a few days ago, so we've switched your AI receptionist off and released its number, ${formatPhone(phone)}. ` +
            `Nothing else has changed: your services, hours, answers, calls and bookings are all still there.\n\n` +
            `Pick a plan and it's back on within a minute — but with a NEW number, so you'll need to point your call forwarding at it (we'll email you the codes and show them in your portal): ${plans}\n\n` +
            `If you forwarded your business line to ${formatPhone(phone)}, dial *73 from that phone (AT&T/T-Mobile: ##21#) to undo it, or your callers will hear a disconnected number.\n\n` +
            questionsLine(help),
          html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px">
  <h2 style="margin:0 0 12px;font-size:18px">Your free trial has ended</h2>
  <p style="margin:0 0 10px;font-size:15px">Your trial for <strong>${c.name.replace(/[<>&]/g, "")}</strong> ended a few days ago, so we've switched your AI receptionist off and released its number, <strong>${formatPhone(phone)}</strong>.</p>
  <p style="margin:0 0 10px;font-size:15px">Nothing else has changed — your services, hours, answers, calls and bookings are all still there.</p>
  <p style="margin:0 0 10px;font-size:15px"><a href="${plans}">Pick a plan</a> and it's back on within a minute — but with a <strong>new number</strong>, so you'll need to point your call forwarding at it. We'll email you the codes and show them in your portal.</p>
  <p style="margin:0 0 10px;font-size:15px;color:#b45309">If you forwarded your business line to ${formatPhone(phone)}, dial <strong>*73</strong> from that phone (AT&amp;T/T-Mobile: <strong>##21#</strong>) to undo it — otherwise your callers will hear a disconnected number.</p>
  <p style="color:#999;font-size:12px;margin-top:18px">${questionsLineHtml(help)} · FrontDesk AI</p>
</div>`,
        });
      }
    } catch (err) {
      failed += 1;
      logger.error("trial.lapsed.release_failed", {
        clientId: c.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { released, failed };
}

/**
 * The day a free trial ends unpaid: switch its live agent to taking messages
 * only (billing-hold.ts) — before the number is released three days later.
 *
 * The rule itself is worked out from the trial date and the subscription
 * every time the agent is published, so this job only has to publish once;
 * `trialHoldAt` records that it did. Paying republishes the full agent from
 * the Stripe webhook. Fail-soft per business: a Retell hiccup leaves the flag
 * unset, so tomorrow's run tries again.
 */
export async function runTrialHold(now = new Date()): Promise<{ held: number; failed: number }> {
  const rows = await db
    .select({ id: clients.id, orgId: clients.orgId, setupFlags: clients.setupFlags })
    .from(clients)
    .leftJoin(subscriptions, eq(subscriptions.clientId, clients.id))
    .where(
      and(
        isNull(clients.deletedAt),
        eq(clients.status, "trial"),
        isNotNull(clients.trialEndsAt),
        lt(clients.trialEndsAt, now),
        isNotNull(clients.retellLlmId),
        sql`coalesce(${subscriptions.status}::text, '') not in ('active', 'trialing')`,
        sql`${clients.setupFlags}->>'trialHoldAt' is null`,
      ),
    );

  let held = 0;
  let failed = 0;
  for (const c of rows) {
    if (c.setupFlags?.comped) continue;
    try {
      // Lazy: agent-publish pulls in the whole calendar/voice stack.
      const { syncAgentPrompt } = await import("@/lib/agent-publish");
      const synced = await syncAgentPrompt(c.orgId, c.id);
      if (!synced) continue; // Retell not configured / not provisioned: nothing to switch.
      await db
        .update(clients)
        .set({
          setupFlags: sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{trialHoldAt}', to_jsonb(${now.toISOString()}::text))`,
        })
        .where(eq(clients.id, c.id));
      held += 1;
      logger.info("trial.hold.messages_only", { clientId: c.id });
    } catch (err) {
      failed += 1;
      logger.error("trial.hold.failed", {
        clientId: c.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { held, failed };
}
