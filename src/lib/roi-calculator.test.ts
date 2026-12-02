import { describe, expect, it } from "vitest";
import { PLANS, YEARLY_MONTHS_CHARGED } from "@/config/plans";
import { breakdownText, calculateMissedCallRevenue, DEFAULT_INPUT, normalizeInput, WEEKS_PER_MONTH } from "./roi-calculator";
import { formatCurrencyCents } from "./format";

describe("calculateMissedCallRevenue", () => {
  it("is plain arithmetic on the visitor's own numbers", () => {
    const r = calculateMissedCallRevenue({
      missedCallsPerWeek: 10,
      avgJobValueDollars: 300,
      closeRatePct: 30,
      recoveryPct: 50,
    });
    // 10/wk × (52/12) ≈ 43.33 calls/mo × 30% = 13 customers × $300 = $3,900/mo
    expect(r.missedCallsPerMonth).toBeCloseTo(10 * WEEKS_PER_MONTH, 6);
    expect(r.lostCustomersPerMonth).toBeCloseTo(13, 6);
    expect(r.lostMonthlyCents).toBe(390_000);
    expect(r.lostYearlyCents).toBe(390_000 * 12);
    expect(r.recoveredMonthlyCents).toBe(195_000);
  });

  it("compares against the real cheapest list price, so a price change flows through", () => {
    const r = calculateMissedCallRevenue(DEFAULT_INPUT);
    expect(r.planMonthlyCents).toBe(PLANS.backup.monthlyPriceCents);
    expect(r.planName).toBe(PLANS.backup.name);
    expect(r.planYearlyCents).toBe(PLANS.backup.monthlyPriceCents * YEARLY_MONTHS_CHARGED);
    expect(r.netMonthlyCents).toBe(r.recoveredMonthlyCents - r.planMonthlyCents);
    expect(r.netYearlyCents).toBe(r.recoveredYearlyCents - r.planYearlyCents);
  });

  it("break-even: how many customers pay for the plan", () => {
    const r = calculateMissedCallRevenue({ ...DEFAULT_INPUT, avgJobValueDollars: 300 });
    expect(r.breakEvenCustomersPerMonth).toBe(Math.ceil(PLANS.backup.monthlyPriceCents / 30_000));
    expect(calculateMissedCallRevenue({ ...DEFAULT_INPUT, avgJobValueDollars: 0 }).breakEvenCustomersPerMonth).toBeNull();
  });

  it("zero missed calls means zero at risk, and the net is just the plan cost", () => {
    const r = calculateMissedCallRevenue({ ...DEFAULT_INPUT, missedCallsPerWeek: 0 });
    expect(r.lostMonthlyCents).toBe(0);
    expect(r.netMonthlyCents).toBe(-PLANS.backup.monthlyPriceCents);
  });
});

describe("normalizeInput never trusts the browser", () => {
  it("clamps, coerces and defaults", () => {
    expect(normalizeInput({ missedCallsPerWeek: -5, avgJobValueDollars: 1e12, closeRatePct: 250, recoveryPct: -1 })).toEqual({
      missedCallsPerWeek: 0,
      avgJobValueDollars: 100_000,
      closeRatePct: 100,
      recoveryPct: 0,
    });
    expect(normalizeInput({ missedCallsPerWeek: "abc", avgJobValueDollars: "", closeRatePct: NaN, recoveryPct: undefined })).toEqual(
      DEFAULT_INPUT,
    );
    expect(normalizeInput({ avgJobValueDollars: "$1,250", closeRatePct: "35%" })).toMatchObject({
      avgJobValueDollars: 1250,
      closeRatePct: 35,
    });
    expect(normalizeInput({ missedCallsPerWeek: Infinity })).toMatchObject({ missedCallsPerWeek: DEFAULT_INPUT.missedCallsPerWeek });
  });
});

describe("breakdownText", () => {
  it("states the assumption and does not promise results", () => {
    const text = breakdownText(calculateMissedCallRevenue(DEFAULT_INPUT), formatCurrencyCents);
    expect(text).toContain("$3,900 a month");
    expect(text).toContain("your assumption, not a promise");
    expect(text).not.toMatch(/guarantee/i);
  });
});
