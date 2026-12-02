import { describe, expect, it } from "vitest";
import { changePlanBillingParams, isCardError, isUpgrade } from "./plan-change";

describe("isUpgrade", () => {
  it("is true when the new plan costs more than what the subscription charges", () => {
    expect(isUpgrade({ currentAmountCents: 39_900, currentPlan: "starter", nextPlan: "pro", interval: "month" })).toBe(true);
    expect(isUpgrade({ currentAmountCents: 59_900, currentPlan: "pro", nextPlan: "starter", interval: "month" })).toBe(false);
  });
  it("measures from the price actually paid, not today's list price", () => {
    // Old $149 Rescue → Starter $399 is an upgrade; old $500 Pro → Starter $399 is not.
    expect(isUpgrade({ currentAmountCents: 14_900, currentPlan: "backup", nextPlan: "starter", interval: "month" })).toBe(true);
    expect(isUpgrade({ currentAmountCents: 50_000, currentPlan: "pro", nextPlan: "starter", interval: "month" })).toBe(false);
  });
  it("uses the stored plan's list price when Stripe gave no amount", () => {
    expect(isUpgrade({ currentAmountCents: null, currentPlan: "backup", nextPlan: "pro", interval: "month" })).toBe(true);
    expect(isUpgrade({ currentAmountCents: undefined, currentPlan: "pro", nextPlan: "backup", interval: "year" })).toBe(false);
  });
  it("compares yearly prices on the yearly basis", () => {
    expect(isUpgrade({ currentAmountCents: 199_000, currentPlan: "backup", nextPlan: "starter", interval: "year" })).toBe(true);
  });
});

describe("changePlanBillingParams", () => {
  it("bills an upgrade now and refuses it if the payment fails", () => {
    expect(changePlanBillingParams(true)).toEqual({ proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete" });
  });
  it("queues the proration for a downgrade", () => {
    expect(changePlanBillingParams(false)).toEqual({ proration_behavior: "create_prorations" });
  });
  it("queues it too while still in a Stripe trial (nothing has been charged yet)", () => {
    expect(changePlanBillingParams(true, { trialing: true })).toEqual({ proration_behavior: "create_prorations" });
  });
});

describe("isCardError", () => {
  it("recognises Stripe card failures only", () => {
    expect(isCardError({ type: "StripeCardError" })).toBe(true);
    expect(isCardError({ code: "card_declined" })).toBe(true);
    expect(isCardError(new Error("timeout"))).toBe(false);
    expect(isCardError(null)).toBe(false);
  });
});
