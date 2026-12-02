import type Stripe from "stripe";
import { after } from "next/server";
import { db } from "@/db";
import { clients, subscriptions } from "@/db/schema";
import { eq, or, sql } from "drizzle-orm";
import { planSyncPatch, resolvePlanKey } from "@/lib/plan-sync";
import { modeForKind, planForwardingChange } from "@/lib/forwarding-change";
import { announceForwardingChange } from "@/lib/forwarding-change-run";
import { getStripe, subscriptionPeriodEnd } from "@/lib/stripe";
import {
  getWebhookEventStatus,
  markWebhookProcessed,
  recordWebhookEvent,
} from "@/lib/data/webhook-events";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { PLANS, type PlanKey } from "@/config/plans";
import { planFromPriceId } from "@/lib/stripe-prices";
import { chargedMonthlyCents } from "@/lib/mrr-math";
import { provisionNumberAfterPayment } from "@/lib/provision";
import { clientIdForInvoice, notifyBillingHold, notifyPaymentFailed } from "@/lib/payment-failed";
import { onPaymentHold } from "@/lib/billing-hold";
import { recordFirstPayment } from "@/lib/data/subscription-payment";
import { isSuspended } from "@/lib/operator/suspension";
import { shouldIgnoreSubscriptionEvent } from "@/lib/billing-subscription";

export const runtime = "nodejs";

type SubStatus = (typeof subscriptions.$inferInsert)["status"];

/** Map Stripe's subscription status onto our enum. */
function mapStatus(s: Stripe.Subscription.Status): SubStatus {
  switch (s) {
    case "trialing":
    case "active":
    case "past_due":
    case "canceled":
    case "paused":
    case "incomplete":
      return s;
    case "unpaid":
      return "past_due";
    case "incomplete_expired":
      return "canceled";
    default:
      return "incomplete";
  }
}


async function upsert(clientId: string, sub: Stripe.Subscription): Promise<SubStatus> {
  // What the subscription is ACTUALLY on right now decides the plan: its Price
  // ID (monthly and yearly map to the same plan), then its amount/interval.
  // The plan stamped in metadata at checkout is only the last resort — it
  // never changes when the customer switches plans in Stripe's customer
  // portal or dashboard, so trusting it first left them on the old plan's
  // features (and limits) after the switch.
  const item = sub.items?.data?.[0]?.price;
  const planKey: PlanKey | undefined =
    planFromPriceId(item?.id) ??
    resolvePlanKey(sub.metadata?.plan, item ? { unitAmount: item.unit_amount, interval: item.recurring?.interval } : null) ??
    undefined;
  const plan = planKey ? PLANS[planKey] : undefined;
  const [previous] = await db
    .select({
      plan: subscriptions.plan,
      status: subscriptions.status,
      stripeSubscriptionId: subscriptions.stripeSubscriptionId,
    })
    .from(subscriptions)
    .where(eq(subscriptions.clientId, clientId))
    .limit(1);
  if (
    shouldIgnoreSubscriptionEvent({
      incomingId: sub.id,
      incomingStatus: sub.status,
      currentId: previous?.stripeSubscriptionId,
      currentStatus: previous?.status,
    })
  ) {
    logger.info("stripe.webhook.ignored_stale_subscription", {
      clientId,
      ignored: sub.id,
      ignoredStatus: sub.status,
      kept: previous?.stripeSubscriptionId,
      keptStatus: previous?.status,
    });
    return (previous?.status ?? "canceled") as SubStatus;
  }
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;

  const values = {
    clientId,
    stripeCustomerId: customerId,
    stripeSubscriptionId: sub.id,
    plan: planKey ?? null,
    // What this subscription actually charges, not today's list price: a
    // customer who signed at an earlier price keeps it in Stripe, so MRR and
    // their billing card must keep it too.
    monthlyPriceCents: chargedMonthlyCents(item) ?? plan?.monthlyPriceCents ?? null,
    setupFeeCents: plan?.setupFeeCents ?? null,
    status: mapStatus(sub.status),
    currentPeriodEnd: subscriptionPeriodEnd(sub),
  };

  await db
    .insert(subscriptions)
    .values(values)
    .onConflictDoUpdate({ target: subscriptions.clientId, set: values });
  await applyPlanToClient(clientId, planKey ?? null, values.status ?? "incomplete", previous?.plan ?? null, {
    previousStatus: previous?.status ?? null,
    stripeStatus: sub.status,
    subscriptionId: sub.id,
  });
  return values.status;
}

/**
 * The business a subscription event is for. Our checkouts stamp
 * metadata.clientId; a subscription changed in Stripe's own dashboard or
 * customer portal may not carry it, so fall back to the row we already hold
 * for that subscription or customer. Unknown → null (logged, ignored).
 */
async function clientIdForSubscription(sub: Stripe.Subscription): Promise<string | null> {
  const fromMeta = sub.metadata?.clientId;
  if (fromMeta) return fromMeta;
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  const [row] = await db
    .select({ clientId: subscriptions.clientId })
    .from(subscriptions)
    .where(
      customerId
        ? or(eq(subscriptions.stripeSubscriptionId, sub.id), eq(subscriptions.stripeCustomerId, customerId))
        : eq(subscriptions.stripeSubscriptionId, sub.id),
    )
    .limit(1);
  return row?.clientId ?? null;
}

/**
 * Make the business match what it bought: live (so gates bind), Rescue on
 * missed-only answering, staff mode only on Pro, language support on every plan —
 * then republish the live agent so the phone line matches too.
 */
async function applyPlanToClient(
  clientId: string,
  plan: PlanKey | null,
  subStatus: string,
  previousPlan: string | null,
  billing: {
    previousStatus: string | null;
    /** Stripe's own status — "unpaid" is stored as past_due, so it's only visible here. */
    stripeStatus: Stripe.Subscription.Status;
    subscriptionId: string;
  } = { previousStatus: null, stripeStatus: "active", subscriptionId: "" },
): Promise<void> {
  const client = await db.query.clients.findFirst({ where: eq(clients.id, clientId) });
  if (!client) return;
  // An operator suspended or deleted this business. The subscription mirror above
  // still records what Stripe says, but a Stripe event must never switch the AI
  // back on, flip the status, or buy a number for it.
  if (client.deletedAt || isSuspended(client)) {
    logger.info("stripe.webhook.skipped_suspended", { clientId, status: billing.stripeStatus });
    return;
  }

  // Stripe "unpaid" (every retry failed, subscription kept) is a billing hold;
  // the enum stores it as past_due, so remember it in a flag. Paying clears it.
  const wasUnpaid = Boolean(client.setupFlags?.stripeUnpaidAt);
  const isUnpaid = billing.stripeStatus === "unpaid";
  if (isUnpaid !== wasUnpaid && (isUnpaid || subStatus === "active" || subStatus === "trialing")) {
    await db
      .update(clients)
      .set({
        setupFlags: isUnpaid
          ? sql`jsonb_set(coalesce(${clients.setupFlags}, '{}'::jsonb), '{stripeUnpaidAt}', to_jsonb(${new Date().toISOString()}::text))`
          : sql`coalesce(${clients.setupFlags}, '{}'::jsonb) - 'stripeUnpaidAt'`,
      })
      .where(eq(clients.id, clientId));
  }
  const holdFacts = {
    status: client.status,
    comped: Boolean(client.setupFlags?.comped),
    subscriptionStatus: subStatus,
    stripeUnpaid: isUnpaid || (wasUnpaid && subStatus === "past_due"),
  };
  const onHold = onPaymentHold(holdFacts);
  const statusChanged = billing.previousStatus !== subStatus || isUnpaid !== wasUnpaid;
  if (onHold && statusChanged) {
    logger.info("stripe.webhook.billing_hold", { clientId, status: billing.stripeStatus });
    const reason = isUnpaid ? "unpaid" : "canceled";
    after(() =>
      notifyBillingHold(clientId, reason, `${reason}:${billing.subscriptionId}`).catch((err) =>
        logger.warn("stripe.webhook.billing_hold_notify_failed", {
          clientId,
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }
  const patch = planSyncPatch(
    {
      status: client.status,
      comped: Boolean(client.setupFlags?.comped),
      answeringMode: client.answeringMode,
      staffModeEnabled: client.staffModeEnabled,
      languages: client.languages,
      trialLapsed: Boolean(client.setupFlags?.trialLapsedAt),
    },
    plan,
    subStatus,
    previousPlan,
  );
  const changed = Object.keys(patch).length > 0;
  if (changed) {
    // Going live clears the trial-lapse markers, so a later pause by the owner
    // is never mistaken for a lapse and undone by a plan change.
    const flags = client.setupFlags ?? {};
    const clearLapse =
      patch.status === "live" && (flags.trialLapsedAt || flags.trialHoldAt || flags.trialMinuteCapAt);
    await db
      .update(clients)
      .set(
        clearLapse
          ? {
              ...patch,
              // In SQL, so a flag written meanwhile (e.g. a minute-cap mark) isn't lost.
              setupFlags: sql`coalesce(${clients.setupFlags}, '{}'::jsonb) - 'trialLapsedAt' - 'trialHoldAt' - 'trialMinuteCapAt'`,
            }
          : patch,
      )
      .where(eq(clients.id, clientId));
    logger.info("stripe.webhook.plan_applied", { clientId, plan, patch });
  }
  // Moving to or from Missed-Call Rescue changes how calls are answered, and
  // the owner's carrier forwarding has to change with it — otherwise their own
  // phone stops ringing (all calls still forwarded) or the AI never sees the
  // calls it's paid to answer. Say so, once, by banner and email.
  const forwardingKind =
    client.retellPhoneNumber && (subStatus === "active" || subStatus === "trialing")
      ? planForwardingChange(previousPlan, plan, client.answeringMode, patch.answeringMode)
      : null;
  if (forwardingKind) {
    const mode = modeForKind(forwardingKind, patch.answeringMode ?? client.answeringMode);
    const number = client.retellPhoneNumber!;
    after(() =>
      announceForwardingChange(clientId, { at: new Date().toISOString(), kind: forwardingKind, mode, number }),
    );
  }
  // A status change can put the AI on (or take it off) the messages-only
  // billing hold, so it republishes too — the prompt is worked out from the
  // subscription every time (agent-publish.ts).
  if (changed || previousPlan !== plan || statusChanged) {
    const orgId = client.orgId;
    // Lazy: agent-publish pulls in the whole calendar/voice stack.
    after(() =>
      import("@/lib/agent-publish")
        .then(({ syncAgentPrompt }) => syncAgentPrompt(orgId, clientId))
        .catch((err) =>
        logger.warn("stripe.webhook.agent_resync_failed", {
          clientId,
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }
}


/** Subscription id on a Stripe invoice — new Invoice parent shape, or the legacy field. */
export function subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const fromParent = invoice.parent?.subscription_details?.subscription;
  if (typeof fromParent === "string" && fromParent) return fromParent;
  if (fromParent && typeof fromParent === "object" && "id" in fromParent) {
    const id = (fromParent as { id?: unknown }).id;
    if (typeof id === "string" && id) return id;
  }
  const legacy = (invoice as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof legacy === "string" && legacy) return legacy;
  if (legacy && typeof legacy === "object" && typeof legacy.id === "string" && legacy.id) return legacy.id;
  return null;
}

/**
 * invoice.paid / invoice.payment_succeeded: a trial just converted, or a
 * first invoice was collected. Upsert the subscription (so a race with
 * customer.subscription.updated still leaves status current), record a real
 * payment when amount_paid > 0, and try to provision. Toll-free buying is
 * gated on status = 'active' AND first_paid_at inside claimBuy, so a $0
 * trial invoice or a 100%-off promo invoice is a no-op for the texting
 * number. A later invoice with amount_paid > 0 sets first_paid_at and buys.
 */
async function unlockAfterInvoicePaid(invoice: Stripe.Invoice): Promise<void> {
  const clientId = await clientIdForInvoice(invoice);
  if (!clientId) {
    logger.warn("stripe.invoice_paid.unknown_client", { invoiceId: invoice.id });
    return;
  }
  const subId = subscriptionIdFromInvoice(invoice);
  if (subId) {
    const sub = await getStripe().subscriptions.retrieve(subId);
    const status = await upsert(clientId, sub);
    await recordFirstPayment(clientId, invoice.amount_paid);
    unlockNumberIfPaid(clientId, status);
    return;
  }
  // No subscription on the invoice: still try (claimBuy checks current status
  // and first_paid_at).
  await recordFirstPayment(clientId, invoice.amount_paid);
  unlockNumberIfPaid(clientId, "active");
}

/**
 * A paying or carded business may have its phone number (number-gate.ts). The
 * moment a card is on file or a payment lands, hand it over — after the
 * response, so Stripe isn't kept waiting on the voice vendor. Idempotent: a
 * business that already has a number is skipped, and the first-provision lock
 * stops a replay buying twice.
 */
function unlockNumberIfPaid(clientId: string, status: SubStatus): void {
  if (status !== "active" && status !== "trialing") return;
  after(() =>
    provisionNumberAfterPayment(clientId).catch((err) =>
      logger.warn("stripe.webhook.number_after_payment_failed", {
        clientId,
        error: err instanceof Error ? err.message : String(err),
      }),
    ),
  );
}

/**
 * Stripe webhook (§EPIC A4). Signature-verified; keeps the `subscriptions` table
 * in sync with checkout completions and subscription lifecycle events.
 */
export async function POST(req: Request): Promise<Response> {
  const sig = req.headers.get("stripe-signature");
  if (!sig || !env.STRIPE_WEBHOOK_SECRET) {
    return new Response("Stripe webhook not configured", { status: 400 });
  }

  const body = await req.text();
  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(body, sig, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    logger.error("stripe.webhook.bad_signature", {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Response("Invalid signature", { status: 400 });
  }

  // Same ledger the Retell webhook keeps: one row per event. These events
  // decide whether a business is paying — the one category of webhook where
  // "we have no record of receiving it" is an unacceptable answer during a
  // billing dispute.
  //
  // Only an event that was actually HANDLED short-circuits. The row used to be
  // written before processing and every replay was skipped on sight, so when
  // the handler failed and returned 500, each of Stripe's retries hit the
  // ledger, got "200 already processed", and the event was lost for good. Now a
  // row left at "received"/"failed" is processed again; the upsert below is
  // idempotent, so a replay racing an in-flight first attempt is harmless.
  const { isNew } = await recordWebhookEvent({
    source: "stripe",
    externalId: event.id,
    eventType: event.type,
    payload: event,
  });
  if (!isNew) {
    const status = await getWebhookEventStatus("stripe", event.id);
    if (status === "processed" || status === "ignored") {
      return new Response("ok (already processed)", { status: 200 });
    }
    logger.info("stripe.webhook.reprocessing", { eventId: event.id, previousStatus: status });
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const clientId = session.metadata?.clientId;
      if (clientId && session.subscription) {
        const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
        const sub = await getStripe().subscriptions.retrieve(subId);
        const status = await upsert(clientId, sub);
        await recordFirstPayment(clientId, session.amount_total);
        unlockNumberIfPaid(clientId, status);
      }
    } else if (event.type.startsWith("customer.subscription.")) {
      const sub = event.data.object as Stripe.Subscription;
      const clientId = await clientIdForSubscription(sub);
      if (clientId) unlockNumberIfPaid(clientId, await upsert(clientId, sub));
      else logger.warn("stripe.webhook.subscription_unknown_client", { subscriptionId: sub.id, type: event.type });
    } else if (event.type === "invoice.paid" || event.type === "invoice.payment_succeeded") {
      // Trial ending or first real payment. customer.subscription.updated
      // usually arrives too; this is the backup so the texting number is
      // bought once they actually pay (amount_paid > 0), even if the two race.
      await unlockAfterInvoicePaid(event.data.object);
    } else if (event.type === "invoice.payment_failed") {
      // Status itself arrives as customer.subscription.updated (past_due);
      // this is the heads-up — the owner, with the next retry date, and Ari,
      // once per invoice — so the card is fixed before the retries run out.
      // Nothing is switched off here: the hold only starts when the
      // subscription itself ends (canceled / unpaid; billing-hold.ts).
      await notifyPaymentFailed(event.data.object);
    }
  } catch (err) {
    logger.error("stripe.webhook.handler_failed", {
      type: event.type,
      eventId: event.id,
      error: err instanceof Error ? err.message : String(err),
    });
    // Stripe retries a 500 with backoff for up to three days. That is exactly
    // what we want here: these events carry whether a business is paying. A 200
    // told Stripe "recorded" and threw the only copy away, so a transient blip
    // during checkout left a paying customer marked unpaid, permanently, and
    // the only trace was a line in a log nobody reads.
    // Keep the receipt but mark it failed, so the retry is processed rather
    // than short-circuited as a duplicate. A ledger hiccup here must not turn
    // the 500 into something else.
    await markWebhookProcessed("stripe", event.id, "failed").catch(() => undefined);
    return new Response("Handler failed", { status: 500 });
  }

  await markWebhookProcessed("stripe", event.id, "processed");
  return new Response("ok", { status: 200 });
}
