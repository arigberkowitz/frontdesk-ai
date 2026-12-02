import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { TRIAL_MINUTE_CAP, COST_ASSUMPTIONS } from "@/config/plans";
import { notifier } from "@/lib/notifier";
import { env, integrations } from "@/lib/env";
import { logger } from "@/lib/logger";
import { questionsLine, questionsLineHtml } from "@/lib/lifecycle";
import { countedMinutesSince } from "@/lib/minute-cap-run";

/**
 * A cost cap for free trials.
 *
 * A trial pays nothing but every call minute costs us money, and a trial
 * business that forwards a busy line could burn hundreds of dollars in Retell
 * minutes before day 14. Paid plans have soft caps that only send emails
 * (minute-cap.ts) — a trial has no revenue to justify that, so past
 * TRIAL_MINUTE_CAP minutes the AI drops to taking messages only: the same
 * "billing hold" an ended trial gets (billing-hold.ts), so callers still reach
 * the owner and nothing is lost. The owner and the operator are emailed once.
 * Paying lifts it (the Stripe webhook clears `trialMinuteCapAt`).
 *
 * Checked after every ended call on a trial (Retell webhook) so a busy line is
 * stopped within one call, plus a daily sweep as the backstop.
 */

export const trialMinutesLeft = (used: number, cap = TRIAL_MINUTE_CAP) => Math.max(0, cap - used);
export const trialCapReached = (used: number, cap = TRIAL_MINUTE_CAP) => used >= cap;

/** Roughly what the minutes cost us, for the operator's email. */
export const trialCostCents = (minutes: number) => minutes * COST_ASSUMPTIONS.retellPerMinuteCents;

export type CapOutcome = "capped" | "under" | "skipped" | "failed";

/** An unpaid, uncomped, open trial that hasn't been capped yet. */
const eligible = (clientId: string) =>
  and(
    eq(clients.id, clientId),
    eq(clients.status, "trial"),
    isNull(clients.deletedAt),
    sql`coalesce(${clients.setupFlags}->>'comped', 'false') <> 'true'`,
    sql`${clients.setupFlags}->>'trialMinuteCapAt' is null`,
    sql`not exists (
      select 1 from subscriptions s
      where s.client_id = ${clients.id}
        and s.deleted_at is null
        and s.status in ('active', 'trialing')
    )`,
  );

export async function enforceTrialMinuteCap(clientId: string, now = new Date()): Promise<CapOutcome> {
  try {
    const [c] = await db
      .select({
        id: clients.id,
        orgId: clients.orgId,
        name: clients.name,
        ownerEmail: clients.ownerEmail,
        blocked: sql<string[] | null>`${clients.setupFlags}->'blockedNumbers'`,
      })
      .from(clients)
      .where(eligible(clientId))
      .limit(1);
    if (!c) return "skipped";

    const used = await countedMinutesSince(c.id, new Date(0), Array.isArray(c.blocked) ? c.blocked : []);
    if (!trialCapReached(used)) return "under";

    // One conditional write decides who caps it, so two calls ending at once
    // (or the sweep racing a webhook) send one set of emails, not two.
    const claimed = await db
      .update(clients)
      .set({
        setupFlags: sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{trialMinuteCapAt}', to_jsonb(${now.toISOString()}::text))`,
      })
      .where(eligible(clientId))
      .returning({ id: clients.id });
    if (claimed.length === 0) return "skipped";

    // Switch the live agent to taking messages. If that fails, take the mark
    // back so the next call or tomorrow's sweep tries again — a cap that is
    // recorded but not applied is worse than no cap.
    try {
      const { syncAgentPrompt } = await import("@/lib/agent-publish");
      await syncAgentPrompt(c.orgId, c.id);
    } catch (err) {
      await db
        .update(clients)
        .set({ setupFlags: sql`coalesce(${clients.setupFlags}, '{}'::jsonb) - 'trialMinuteCapAt'` })
        .where(eq(clients.id, c.id));
      logger.error("trial.minute_cap.publish_failed", {
        clientId: c.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return "failed";
    }
    logger.warn("trial.minute_cap.reached", { clientId: c.id, used, cap: TRIAL_MINUTE_CAP });
    await notify(c, used);
    return "capped";
  } catch (err) {
    logger.error("trial.minute_cap.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return "failed";
  }
}

async function notify(c: { id: string; name: string; ownerEmail: string | null }, used: number): Promise<void> {
  const base = env.APP_URL.replace(/\/$/, "");
  const plans = `${base}/portal/guidelines#plans`;
  const help = `${base}/portal/settings/help`;
  const esc = (s: string) => s.replace(/[<>&"]/g, "");

  const to = c.ownerEmail?.trim();
  if (to && integrations.resend()) {
    await notifier
      .sendEmail({
        to,
        subject: `Your free trial has used its ${TRIAL_MINUTE_CAP} call minutes — ${c.name}`,
        text:
          `Your AI receptionist for ${c.name} has answered ${used} minutes of calls, which is the most a free trial includes (${TRIAL_MINUTE_CAP}).\n\n` +
          `Until you pick a plan it will keep answering, but only to take a message — the team still hears about every call. Nothing is lost.\n\n` +
          `Pick a plan and full receptionist service (booking, answering questions) is back on within a minute: ${plans}\n\n` +
          questionsLine(help),
        html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px">
  <h2 style="margin:0 0 12px;font-size:18px">Your free trial has used its call minutes</h2>
  <p style="margin:0 0 10px;font-size:15px">Your AI receptionist for <strong>${esc(c.name)}</strong> has answered <strong>${used} minutes</strong> of calls — the most a free trial includes (${TRIAL_MINUTE_CAP}).</p>
  <p style="margin:0 0 10px;font-size:15px">Until you pick a plan it keeps answering, but only to take a message. The team still hears about every call; nothing is lost.</p>
  <p style="margin:0 0 10px;font-size:15px"><a href="${plans}">Pick a plan</a> and full service — booking, answering questions — is back on within a minute.</p>
  <p style="color:#999;font-size:12px;margin-top:18px">${questionsLineHtml(help)} · FrontDesk AI</p>
</div>`,
      })
      .catch((err) =>
        logger.warn("trial.minute_cap.owner_email_failed", { clientId: c.id, error: err instanceof Error ? err.message : String(err) }),
      );
  }
  await notifier
    .sendEmail({
      to: env.ALERT_EMAIL,
      subject: `Trial capped at ${TRIAL_MINUTE_CAP} minutes — ${c.name}`,
      text:
        `${c.name} is on a free trial and has used ${used} call minutes (cap ${TRIAL_MINUTE_CAP}, about $${(trialCostCents(used) / 100).toFixed(0)} of Retell minutes).\n\n` +
        `Its AI now takes messages only until it picks a plan. If this is a pilot you want to run free, mark it comped instead: ${base}/clients/${c.id}\n`,
    })
    .catch((err) =>
      logger.warn("trial.minute_cap.admin_email_failed", { clientId: c.id, error: err instanceof Error ? err.message : String(err) }),
    );
}

/** Daily backstop: every open, unpaid trial that has calls but isn't capped yet. */
export async function runTrialMinuteCapSweep(now = new Date(), limit = 200): Promise<{ capped: number; failed: number }> {
  const rows = await db
    .select({ id: clients.id })
    .from(clients)
    .where(
      and(
        eq(clients.status, "trial"),
        isNull(clients.deletedAt),
        sql`coalesce(${clients.setupFlags}->>'comped', 'false') <> 'true'`,
        sql`${clients.setupFlags}->>'trialMinuteCapAt' is null`,
        sql`exists (select 1 from calls k where k.client_id = ${clients.id} and k.deleted_at is null)`,
      ),
    )
    .limit(limit);
  let capped = 0;
  let failed = 0;
  for (const r of rows) {
    const out = await enforceTrialMinuteCap(r.id, now);
    if (out === "capped") capped += 1;
    else if (out === "failed") failed += 1;
  }
  return { capped, failed };
}
