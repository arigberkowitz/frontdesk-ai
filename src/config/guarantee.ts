/**
 * The results-guarantee line ("Books 5 appointments in your first 30 days or
 * your next month is free").
 *
 * OFF by default, and on purpose. It's a promise we'd have to honour, and the
 * Terms and the service agreement don't define it yet: what counts as a booking
 * (a real customer, not a test call?), which plans qualify, how the credit is
 * claimed. Until Ari has written that down and approved the wording, nothing on
 * the site makes the claim. Set RESULTS_GUARANTEE=on in Vercel to show it on the
 * landing page and the calculator.
 */
export const GUARANTEE_BOOKINGS = 5;
export const GUARANTEE_DAYS = 30;

export const GUARANTEE_HEADLINE = `Books ${GUARANTEE_BOOKINGS} appointments in your first ${GUARANTEE_DAYS} days — or your next month is free.`;

export function resultsGuaranteeOn(): boolean {
  return process.env.RESULTS_GUARANTEE === "on";
}
