"use server";

import { redirect } from "next/navigation";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { subscriptions } from "@/db/schema";
import { audit } from "@/lib/data/audit";
import { requireClientOwner, requireOperator } from "@/lib/auth-guard";
import { assertClientInOrg, getClient } from "@/lib/data/clients";
import { getTrialState } from "@/lib/data/trial";
import { checkoutSubscriptionTrialParams } from "@/lib/billing-trial";
import { getStripe } from "@/lib/stripe";
import { env, integrations } from "@/lib/env";
import { logger } from "@/lib/logger";
import { PLANS, type PlanKey } from "@/config/plans";
import { type ActionState } from "./types";
import { intervalPriceCents, verifiedStripePriceId, type PriceReader } from "@/lib/stripe-prices";
import { changePlanBillingParams, isCardError, isUpgrade } from "@/lib/plan-change";
import { ensureProduct, productIdFor, type ProductStore } from "@/lib/stripe-products";
import {
  checkoutAutomaticTaxParams,
  inlinePriceTaxBehavior,
  subscriptionAutomaticTaxParams,
} from "@/lib/stripe-automatic-tax";
import { EXISTING_SUB_STATUSES } from "@/lib/billing-subscription";


const ALREADY_SUBSCRIBED =
  "You're already on a plan — nothing more to pay. Switch plans from Settings → Your plan.";
const ALREADY_SUBSCRIBED_OPERATOR =
  "This business already has a subscription. Switch plans or open the billing portal instead of starting a second checkout.";

/** The Stripe customer to reuse, and whether a second checkout would stack subscriptions. */
async function existingBillingCustomer(clientId: string): Promise<{
  stripeCustomerId: string | null;
  blocksCheckout: boolean;
}> {
  const [row] = await db
    .select({
      stripeCustomerId: subscriptions.stripeCustomerId,
      stripeSubscriptionId: subscriptions.stripeSubscriptionId,
      status: subscriptions.status,
    })
    .from(subscriptions)
    .where(eq(subscriptions.clientId, clientId))
    .limit(1);
  return {
    stripeCustomerId: row?.stripeCustomerId ?? null,
    blocksCheckout: Boolean(row?.stripeSubscriptionId && row.status && EXISTING_SUB_STATUSES.has(row.status)),
  };
}

function checkoutCustomerParams(email: string | null | undefined, stripeCustomerId: string | null) {
  // Prefer the existing Stripe customer so a re-subscribe doesn't mint a second one.
  return stripeCustomerId ? { customer: stripeCustomerId } : { customer_email: email || undefined };
}


/**
 * Stripe's tax code for business-use SaaS.
 *
 * Stripe Tax is on by default for accounts created now, and it refuses any
 * inline price whose product has no tax code: "Invalid line_items[0]: the
 * product tax code is missing." Every checkout attempt came back 400 and the
 * customer saw "Couldn't open the payment page", which describes nothing.
 */
const SAAS_TAX_CODE = "txcd_10103001";

/** Log once per checkout when a STRIPE_PRICE_* env no longer matches PLANS. */
const priceMismatch = (detail: Record<string, unknown>) => logger.warn("billing.named_price_mismatch", detail);

/**
 * The subscription line: the pre-made Stripe Price when its env is set
 * (STRIPE_PRICE_<PLAN>_MONTHLY / _YEARLY) AND it charges the amount in PLANS,
 * otherwise an inline price for exactly that amount.
 */
async function recurringLineItem(
  stripe: PriceReader & ProductStore,
  planKey: PlanKey,
  planName: string,
  interval: "month" | "year",
  amount: number,
) {
  const price = await verifiedStripePriceId(stripe, planKey, interval, priceMismatch);
  if (price) return { quantity: 1, price };
  // Reuse one Stripe Product per plan+interval. `product_data` would mint a
  // new Product on every single checkout.
  const product = await planProductId(stripe, planKey, planName, interval);
  return {
    quantity: 1,
    price_data: {
      currency: "usd",
      unit_amount: amount,
      recurring: { interval },
      product,
      ...inlinePriceTaxBehavior(),
    },
  };
}

/** The reusable Stripe Product for a plan + interval (created on first use). */
async function planProductId(
  stripe: ProductStore,
  planKey: PlanKey,
  planName: string,
  interval: "month" | "year",
): Promise<string> {
  return ensureProduct(stripe, {
    id: productIdFor(planKey, interval),
    name: `FrontDesk AI — ${planName} (${interval}ly)`,
    taxCode: SAAS_TAX_CODE,
  });
}

/**
 * Start a Stripe Checkout for a client: the monthly (or yearly) subscription plus
 * the one-time setup fee, with promo codes enabled so a 100%-off code makes it
 * free. Redirects to Stripe's hosted checkout. The webhook records the result.
 */
export async function startCheckoutAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const user = await requireOperator();
  const clientId = String(formData.get("clientId") ?? "");
  const planKey = String(formData.get("plan") ?? "") as PlanKey;
  const interval = String(formData.get("interval") ?? "month") === "year" ? "year" : "month";

  if (!integrations.stripe()) {
    return { ok: false, error: "Add your Stripe key in Settings to enable billing." };
  }
  const plan = PLANS[planKey];
  if (!plan) return { ok: false, error: "Pick a plan first." };

  const client = await getClient(user.orgId, clientId);
  if (!client) return { ok: false, error: "Client not found." };

  const existing = await existingBillingCustomer(clientId);
  if (existing.blocksCheckout) {
    return { ok: false, error: ALREADY_SUBSCRIBED_OPERATOR };
  }

  // Yearly = 10 months' price (two months free).
  const recurringAmount = intervalPriceCents(planKey, interval);

  let url: string | null = null;
  try {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [
        await recurringLineItem(stripe, planKey, plan.name, interval, recurringAmount),
        ...(plan.setupFeeCents > 0
          ? [
              {
                quantity: 1,
                price_data: {
                  currency: "usd",
                  unit_amount: plan.setupFeeCents,
                  product: await ensureProduct(stripe, {
                    id: productIdFor("setup_fee"),
                    name: "One-time setup fee",
                    taxCode: SAAS_TAX_CODE,
                  }),
                  ...inlinePriceTaxBehavior(),
                },
              },
            ]
          : []),
      ],
      allow_promotion_codes: true,
      ...checkoutCustomerParams(client.ownerEmail, existing.stripeCustomerId),
      success_url: `${env.APP_URL}/clients/${clientId}?billing=success`,
      cancel_url: `${env.APP_URL}/clients/${clientId}?billing=cancel`,
      metadata: { clientId, plan: planKey, interval },
      subscription_data: {
        metadata: { clientId, plan: planKey, interval },
        // Operator checkout also charges today — never a Stripe trial.
        ...checkoutSubscriptionTrialParams({ active: false, endsAt: null }),
        ...subscriptionAutomaticTaxParams(),
      },
      ...checkoutAutomaticTaxParams(),
    });
    url = session.url;
  } catch (err) {
    logger.error("billing.checkout.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "Couldn't start checkout. Check your Stripe key and try again." };
  }

  if (!url) return { ok: false, error: "Couldn't start checkout — please try again." };
  redirect(url);
}

/**
 * The business pays for itself.
 *
 * Until now there was no route from "signed up on the website" to "live". The
 * only checkout in the product was operator-gated, so the four plans on the
 * pricing page were dead ends for exactly the person reading them: a stranger
 * clicked "Get started free", built their whole receptionist, pressed Activate,
 * and was asked for a code nobody had given them.
 *
 * The setup fee is deliberately not charged here. It exists to cover setting a
 * business up, and this business is setting itself up — asking someone who
 * found you on the internet for $1,500 before they have heard a single call is
 * how you get a pricing page nobody completes. It still applies to deals closed
 * in person, through the operator checkout above.
 */
export async function startSelfServeCheckoutAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const planKey = String(formData.get("plan") ?? "") as PlanKey;
  const interval = String(formData.get("interval") ?? "month") === "year" ? "year" : "month";

  // The business's own owner/admin — not their staff, and not another tenant.
  const guard = await requireClientOwner(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);

  if (!integrations.stripe()) {
    return {
      ok: false,
      error: "Card payments aren't switched on yet. Get in touch and we'll sort it out.",
    };
  }
  const plan = PLANS[planKey];
  if (!plan) return { ok: false, error: "Pick a plan first." };

  const client = await getClient(guard.user.orgId, clientId);
  if (!client) return { ok: false, error: "Client not found." };

  // The plan cards hide once a business pays, but a stale tab or a second
  // click could still open a new checkout, and Stripe would happily start a
  // SECOND subscription for the same business.
  const trialState = await getTrialState(clientId);
  const existing = await existingBillingCustomer(clientId);
  if (trialState.subscribed || trialState.comped || existing.blocksCheckout) {
    return { ok: false, error: ALREADY_SUBSCRIBED };
  }

  const recurringAmount = intervalPriceCents(planKey, interval);
  // Mid-trial, expired, hold, or a re-subscribe: never a Stripe trial.
  // "Buy now" / "Start my plan now" charges the first month today.
  const trialParams = checkoutSubscriptionTrialParams(trialState);

  let url: string | null = null;
  try {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [
        await recurringLineItem(stripe, planKey, plan.name, interval, recurringAmount),
      ],
      allow_promotion_codes: true,
      ...checkoutCustomerParams(client.ownerEmail, existing.stripeCustomerId),
      success_url: `${env.APP_URL}/portal/guidelines?billing=success`,
      cancel_url: `${env.APP_URL}/portal/guidelines?billing=cancel`,
      metadata: { clientId, plan: planKey, interval, selfServe: "true" },
      subscription_data: {
        metadata: { clientId, plan: planKey, interval },
        ...trialParams,
        ...subscriptionAutomaticTaxParams(),
      },
      ...checkoutAutomaticTaxParams(),
    });
    url = session.url;
    void audit({ clientId, actor: guard.user.id, action: "billing.checkout_opened", detail: { plan: planKey, interval } });
  } catch (err) {
    logger.error("billing.self_serve_checkout.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "Couldn't open the payment page. Try again in a moment." };
  }

  if (!url) return { ok: false, error: "Couldn't open the payment page — please try again." };
  redirect(url);
}

/**
 * Stripe's hosted billing portal: a paying business updates its card, sees
 * invoices, or cancels without emailing anyone. Before this, nothing in the
 * product let a customer cancel or fix a failed card, though the cancel copy
 * already pointed at "the billing portal".
 */
export async function openBillingPortalAction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientOwner(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);
  if (!integrations.stripe()) {
    return { ok: false, error: "Card payments aren't switched on yet. Reach us from Settings → Help." };
  }

  const [sub] = await db
    .select({ customerId: subscriptions.stripeCustomerId })
    .from(subscriptions)
    .where(eq(subscriptions.clientId, clientId))
    .limit(1);
  if (!sub?.customerId) {
    return { ok: false, error: "There's no card on file yet — pick a plan first." };
  }

  let url: string | null = null;
  try {
    const session = await getStripe().billingPortal.sessions.create({
      customer: sub.customerId,
      return_url: `${env.APP_URL}/portal/settings/billing`,
    });
    url = session.url;
    void audit({ clientId, actor: guard.user.id, action: "billing.portal_opened", detail: {} });
  } catch (err) {
    logger.error("billing.portal.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "Couldn't open billing. Try again in a moment, or reach us from Settings → Help." };
  }
  if (!url) return { ok: false, error: "Couldn't open billing — please try again." };
  redirect(url);
}

/**
 * Switch a paying business to another plan, in the product, with proration.
 * Does not attach or extend a Stripe trial. The webhook that follows
 * (customer.subscription.updated) stores the new plan, re-applies its
 * limits and republishes the live agent.
 */
export async function changePlanAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const planKey = String(formData.get("plan") ?? "") as PlanKey;
  const guard = await requireClientOwner(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);
  const plan = PLANS[planKey];
  if (!plan || !plan.listed) return { ok: false, error: "Pick a plan first." };
  if (!integrations.stripe()) {
    return { ok: false, error: "Card payments aren't switched on yet. Reach us from Settings → Help." };
  }

  const [sub] = await db
    .select({ subId: subscriptions.stripeSubscriptionId, plan: subscriptions.plan, status: subscriptions.status })
    .from(subscriptions)
    .where(and(eq(subscriptions.clientId, clientId), isNull(subscriptions.deletedAt)))
    .orderBy(desc(subscriptions.createdAt))
    .limit(1);
  if (!sub?.subId || (sub.status !== "active" && sub.status !== "trialing")) {
    return { ok: false, error: "There's no active plan to change yet — pick a plan first." };
  }
  if (sub.plan === planKey) return { ok: true, message: `You're already on ${plan.name}.` };

  try {
    const stripe = getStripe();
    const current = await stripe.subscriptions.retrieve(sub.subId);
    const item = current.items.data[0];
    if (!item) return { ok: false, error: "Couldn't read your current plan. Reach us from Settings → Help." };
    const interval = item.price.recurring?.interval === "year" ? "year" : "month";
    // Upgrades bill the price difference NOW. With plain "create_prorations"
    // the difference only lands on the next renewal's invoice, so someone could
    // upgrade, use the better plan, close the account, and never pay for it.
    // "error_if_incomplete": if that invoice can't be paid (card declined) the
    // switch is refused instead of leaving them on the bigger plan unpaid.
    // Downgrades keep plain proration: the credit rolls onto the next invoice.
    const upgrade = isUpgrade({
      currentAmountCents: item.price.unit_amount,
      currentPlan: sub.plan as PlanKey | null,
      nextPlan: planKey,
      interval,
    });
    const billingParams = changePlanBillingParams(upgrade, { trialing: sub.status === "trialing" });
    // A named Stripe Price, when one is configured, same as checkout uses.
    // Only if it still charges the current list price; see verifiedStripePriceId.
    const namedPrice = await verifiedStripePriceId(stripe, planKey, interval, priceMismatch);
    if (namedPrice) {
      await stripe.subscriptions.update(sub.subId, {
        items: [{ id: item.id, price: namedPrice }],
        ...billingParams,
        metadata: { ...current.metadata, clientId, plan: planKey },
        ...subscriptionAutomaticTaxParams(),
      });
      void audit({ clientId, actor: guard.user.id, action: "billing.plan_changed", detail: { from: sub.plan, to: planKey, upgrade } });
      return { ok: true, message: `Switched to ${plan.name}. Your receptionist updates in a minute.` };
    }
    // Same reusable Product checkout uses — never mint a new one per switch.
    const product = await planProductId(stripe, planKey, plan.name, interval);
    await stripe.subscriptions.update(sub.subId, {
      items: [
        {
          id: item.id,
          price_data: {
            currency: "usd",
            product,
            unit_amount: intervalPriceCents(planKey, interval),
            recurring: { interval },
            ...inlinePriceTaxBehavior(),
          },
        },
      ],
      ...billingParams,
      metadata: { ...current.metadata, clientId, plan: planKey },
      ...subscriptionAutomaticTaxParams(),
    });
    void audit({ clientId, actor: guard.user.id, action: "billing.plan_changed", detail: { from: sub.plan, to: planKey, upgrade } });
  } catch (err) {
    logger.error("billing.change_plan.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    if (isCardError(err)) {
      return {
        ok: false,
        error: "Your card was declined for the upgrade, so your plan hasn't changed. Update your card under Manage billing and try again.",
      };
    }
    return { ok: false, error: "Couldn't change your plan just now. Try again in a moment." };
  }
  return { ok: true, message: `Switched to ${plan.name}. Your receptionist updates in a minute.` };
}

/**
 * End a leftover Stripe trial now and take the first payment today.
 *
 * New checkouts no longer start a Stripe trial (billing-trial.ts). This
 * remains for a business that already has a card on a Stripe trial from
 * the earlier "keep your remaining days" checkout: Stripe charges the
 * saved card now, and the webhook that follows (subscription "active",
 * then invoice.paid) records first_paid_at. Owner-only, and only from a
 * Stripe trial — anything else has nothing to start.
 */
export async function startPlanNowAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const clientId = String(formData.get("clientId") ?? "");
  const guard = await requireClientOwner(clientId);
  if (!guard.ok) return { ok: false, error: guard.error };
  await assertClientInOrg(guard.user.orgId, clientId);
  if (!integrations.stripe()) {
    return { ok: false, error: "Card payments aren't switched on yet. Reach us from Settings → Help." };
  }

  const [sub] = await db
    .select({ subId: subscriptions.stripeSubscriptionId, status: subscriptions.status })
    .from(subscriptions)
    .where(and(eq(subscriptions.clientId, clientId), isNull(subscriptions.deletedAt)))
    .orderBy(desc(subscriptions.createdAt))
    .limit(1);
  if (!sub?.subId) return { ok: false, error: "There's no card on file yet — pick a plan first." };
  if (sub.status !== "trialing") {
    return { ok: true, message: "Your plan has already started — nothing more to do." };
  }

  try {
    await getStripe().subscriptions.update(sub.subId, { trial_end: "now", proration_behavior: "none" });
    void audit({ clientId, actor: guard.user.id, action: "billing.trial_ended_early", detail: {} });
  } catch (err) {
    logger.error("billing.start_now.failed", {
      clientId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: "Couldn't start your plan just now. Try again in a moment, or reach us from Settings → Help." };
  }
  return {
    ok: true,
    message: "Your plan has started and your card is being charged. Your receipt is on its way by email.",
  };
}
