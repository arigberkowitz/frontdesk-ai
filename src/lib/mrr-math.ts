/**
 * Monthly-equivalent revenue of a recurring Stripe price, for MRR.
 *
 * A yearly plan is CHARGED at YEARLY_MONTHS_CHARGED (10) months' price — two
 * months free — but it still spreads over 12 calendar months. MRR is "what
 * this subscription is worth per month", so a $1,990 yearly price is
 * $1,990 / 12 = $165.83, not $1,990 / 10 = $199. Dividing by the months
 * charged (10) overstated every yearly customer by 20%.
 */
export const MONTHS_PER_YEAR = 12;

export function chargedMonthlyCents(
  price: { unit_amount: number | null; recurring?: { interval: string } | null } | undefined,
): number | null {
  if (!price?.unit_amount || !price.recurring) return null;
  if (price.recurring.interval === "month") return price.unit_amount;
  if (price.recurring.interval === "year") return Math.round(price.unit_amount / MONTHS_PER_YEAR);
  return null;
}
