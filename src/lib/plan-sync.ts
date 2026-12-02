/**
 * What a purchased plan does to the business record — the pure part, so the
 * whole policy is unit-tested without Stripe or a database.
 *
 * Before this, paying changed nothing on the client: a self-serve signup sat
 * at status "trial" forever, and a trial unlocks every feature, so a $149
 * Missed-Call Rescue customer was quietly running the $500 Pro product.
 */
import { PLANS, YEARLY_MONTHS_CHARGED, type PlanKey } from "@/config/plans";
import { resolveFeatures } from "@/lib/plan-access";
import { parseLanguages, serializeLanguages } from "@/lib/languages";

const hasSpanish = (l: string) => parseLanguages(l).includes("es");

export interface PlanSyncClient {
  status: string;
  comped: boolean;
  answeringMode: string;
  staffModeEnabled: boolean;
  languages: string;
  /**
   * Paused by the trial-lapse job (setup_flags.trialLapsedAt), not by the
   * owner. Paying turns it back on; an owner's own pause is left alone.
   */
  trialLapsed?: boolean;
}

export interface PlanSyncPatch {
  status?: "live";
  trialEndsAt?: null;
  answeringMode?: "all_calls" | "missed_only";
  staffModeEnabled?: boolean;
  languages?: string;
}

const SELLABLE: PlanKey[] = ["backup", "starter", "pro", "scale"];

/**
 * The plan a Stripe subscription is for. The recurring amount decides it (so a
 * plan switched in Stripe's own customer portal or dashboard resolves to the
 * tier it is NOW on); the plan stamped in metadata at checkout is only the
 * fallback for an amount we don't recognise (a custom price, a promo-adjusted
 * line). Metadata never moves when the customer switches plans in Stripe, so
 * it must not outrank what the subscription is actually charging.
 */
export function resolvePlanKey(
  metadataPlan: string | null | undefined,
  item: { unitAmount: number | null | undefined; interval: string | null | undefined } | null,
): PlanKey | null {
  const fromAmount = planFromAmount(item);
  if (fromAmount) return fromAmount;
  if (metadataPlan && (SELLABLE as string[]).includes(metadataPlan)) return metadataPlan as PlanKey;
  return null;
}

function planFromAmount(
  item: { unitAmount: number | null | undefined; interval: string | null | undefined } | null,
): PlanKey | null {
  if (!item?.unitAmount) return null;
  const listed = Object.values(PLANS).filter((p) => p.listed);
  // Current list price first, then earlier ones: a subscription signed at the
  // old price keeps it, and still has to resolve to its plan.
  const amounts = (p: (typeof listed)[number]) => [p.monthlyPriceCents, ...(p.legacyMonthlyPriceCents ?? [])];
  const match = listed.find((p) =>
    amounts(p).some((m) => (item.interval === "year" ? m * YEARLY_MONTHS_CHARGED : m) === item.unitAmount),
  );
  return match?.key ?? null;
}

/**
 * The change to make to the client when a subscription lands or changes.
 * `previousPlan` is what we had stored; a plan-dependent setting the owner
 * chose (e.g. a Starter who prefers missed-only) is only reset when the plan
 * actually changes.
 */
export function planSyncPatch(
  client: PlanSyncClient,
  plan: PlanKey | null,
  subStatus: string,
  previousPlan: string | null,
): PlanSyncPatch {
  const patch: PlanSyncPatch = {};
  const paying = subStatus === "active" || subStatus === "trialing";
  if (!paying || !plan) return patch;

  // Fix 1: paid → live, so plan gates bind. A business the trial-lapse job
  // paused (its trial ran out unpaid) comes back on the moment it pays.
  if (client.status === "trial" || (client.status === "paused" && client.trialLapsed)) {
    patch.status = "live";
    patch.trialEndsAt = null;
  }
  if (client.comped) return patch;

  const features = resolveFeatures({ status: "live", comped: false, subscriptionPlan: plan });
  const planChanged = previousPlan !== plan;

  // Fix 2: Rescue is missed calls only — always. Upgrading out of Rescue turns
  // 24/7 back on.
  if (!features.has("all_calls")) {
    if (client.answeringMode !== "missed_only") patch.answeringMode = "missed_only";
  } else if (planChanged && client.answeringMode === "missed_only" && previousPlan === "backup") {
    patch.answeringMode = "all_calls";
  }

  // Fix 3: staff mode is Pro.
  if (!features.has("staff_mode") && client.staffModeEnabled) patch.staffModeEnabled = false;

  // Fix 6: every plan includes language support. If Spanish is missing on a
  // plan change, add it. Signups still default to English + Spanish; owners
  // pick up to 4 of the 10 languages in settings.
  if (planChanged && !hasSpanish(client.languages)) {
    patch.languages = addSpanish(client.languages);
  }
  return patch;
}

export function addSpanish(languages: string): string {
  if (hasSpanish(languages)) return languages;
  return serializeLanguages([...parseLanguages(languages), "es"]);
}
