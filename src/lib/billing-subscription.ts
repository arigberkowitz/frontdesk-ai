/**
 * Helpers for "one business, one Stripe subscription."
 *
 * A second Checkout for a business that already pays creates a second
 * subscription. When the first one is later canceled (or expires incomplete),
 * the webhook used to overwrite the live row and put the customer on hold
 * even though the other subscription was still current.
 */

/** Statuses that mean a checkout should not open another subscription. */
export const EXISTING_SUB_STATUSES = new Set([
  "active",
  "trialing",
  "past_due",
  "incomplete",
  "paused",
]);

/** A canceled/expired duplicate must not clobber a still-current subscription. */
export function shouldIgnoreSubscriptionEvent(opts: {
  incomingId: string;
  incomingStatus: string;
  currentId: string | null | undefined;
  currentStatus: string | null | undefined;
}): boolean {
  if (!opts.currentId || opts.currentId === opts.incomingId) return false;
  const incomingDead = opts.incomingStatus === "canceled" || opts.incomingStatus === "incomplete_expired";
  const currentLive = EXISTING_SUB_STATUSES.has(opts.currentStatus ?? "");
  return incomingDead && currentLive;
}
