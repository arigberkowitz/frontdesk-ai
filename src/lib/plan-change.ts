import { PLANS, type PlanKey } from "@/config/plans";
import { intervalPriceCents } from "@/lib/stripe-prices";

/**
 * How an in-app plan switch is billed (actions/billing.ts changePlanAction).
 * Pure, so the money rules are unit-tested without Stripe.
 */

/**
 * Is the new plan more expensive than what the customer pays today?
 *
 * Compares what the subscription ACTUALLY charges (a customer who signed at an
 * older, lower price keeps it — their upgrade is measured from that price), and
 * falls back to the stored plan's list price when Stripe didn't tell us.
 */
export function isUpgrade(input: {
  currentAmountCents: number | null | undefined;
  currentPlan: PlanKey | null | undefined;
  nextPlan: PlanKey;
  interval: "month" | "year";
}): boolean {
  const current =
    input.currentAmountCents ??
    (input.currentPlan && PLANS[input.currentPlan] ? intervalPriceCents(input.currentPlan, input.interval) : 0);
  return intervalPriceCents(input.nextPlan, input.interval) > current;
}

/**
 * Stripe update params for the proration of a plan switch.
 *
 * Upgrade: bill the difference immediately (`always_invoice`) and refuse the
 * switch if the card can't pay it (`error_if_incomplete`). Plain
 * `create_prorations` only queues the difference for the NEXT renewal's
 * invoice, which a customer who upgrades and then closes never reaches.
 *
 * Downgrade, or a subscription still in a Stripe trial (nothing has been
 * charged yet, so there's nothing to settle): queue the proration — a credit
 * rolls onto the next invoice.
 */
export function changePlanBillingParams(upgrade: boolean, opts: { trialing?: boolean } = {}): {
  proration_behavior: "always_invoice" | "create_prorations";
  payment_behavior?: "error_if_incomplete";
} {
  if (upgrade && !opts.trialing) {
    return { proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete" };
  }
  return { proration_behavior: "create_prorations" };
}

/** A Stripe card failure (declined, expired…) as opposed to an outage. */
export function isCardError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { type?: string; code?: string; rawType?: string };
  return e.type === "StripeCardError" || e.rawType === "card_error" || e.code === "card_declined";
}
