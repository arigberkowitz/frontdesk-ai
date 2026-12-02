/**
 * The missed-call calculator — "how many calls am I missing, and what are they
 * worth?" Pure and client-safe: the page runs it live in the browser, and the
 * email action re-runs it on the server from the raw inputs so what lands in an
 * inbox is never a number the browser claimed.
 *
 * Honesty rules (it's a sales tool, which is exactly when to be careful):
 *  - "Missed-call revenue" is the plain arithmetic of the visitor's OWN inputs:
 *    missed calls × how many become customers × what a customer is worth. It is
 *    labelled revenue at risk, not a forecast.
 *  - What FrontDesk might win back is the visitor's own assumption (a slider
 *    they control, default 50%), shown next to the plan price. We promise nothing.
 *  - The price comes from PLANS, so a list-price change updates this page too.
 */
import { PLANS, YEARLY_MONTHS_CHARGED } from "@/config/plans";

/** Average weeks in a month (52 / 12). */
export const WEEKS_PER_MONTH = 52 / 12;

export interface CalculatorInput {
  /** Calls the business fails to answer in a typical week. */
  missedCallsPerWeek: number;
  /** What an average new customer is worth, in whole dollars. */
  avgJobValueDollars: number;
  /** Of the callers who'd reach a person, the percent who become customers. */
  closeRatePct: number;
  /** The share of those missed callers FrontDesk wins back (the visitor's assumption). */
  recoveryPct: number;
}

export const DEFAULT_INPUT: CalculatorInput = {
  missedCallsPerWeek: 10,
  avgJobValueDollars: 300,
  closeRatePct: 30,
  recoveryPct: 50,
};

export const LIMITS = {
  missedCallsPerWeek: { min: 0, max: 1000 },
  avgJobValueDollars: { min: 0, max: 100_000 },
  closeRatePct: { min: 0, max: 100 },
  recoveryPct: { min: 0, max: 100 },
} as const;

export interface CalculatorResult {
  input: CalculatorInput;
  missedCallsPerMonth: number;
  /** Customers those missed calls would have become (fractional). */
  lostCustomersPerMonth: number;
  lostMonthlyCents: number;
  lostYearlyCents: number;
  /** What the visitor assumed FrontDesk wins back. */
  recoveredMonthlyCents: number;
  recoveredYearlyCents: number;
  planName: string;
  planMonthlyCents: number;
  /** What the same plan costs billed yearly (two months free). */
  planYearlyCents: number;
  /** Recovered revenue minus plan cost, per month (can be negative). */
  netMonthlyCents: number;
  netYearlyCents: number;
  /** Customers per month it takes to pay for the plan; null when a customer is worth $0. */
  breakEvenCustomersPerMonth: number | null;
}

/** Coerce anything (form strings, NaN, huge numbers) into a safe, in-range input. */
export function normalizeInput(raw: Partial<Record<keyof CalculatorInput, unknown>>): CalculatorInput {
  const num = (v: unknown, fallback: number, lo: number, hi: number) => {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(/[$,%\s,]/g, "")) : NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  };
  const L = LIMITS;
  return {
    missedCallsPerWeek: num(raw.missedCallsPerWeek, DEFAULT_INPUT.missedCallsPerWeek, L.missedCallsPerWeek.min, L.missedCallsPerWeek.max),
    avgJobValueDollars: num(raw.avgJobValueDollars, DEFAULT_INPUT.avgJobValueDollars, L.avgJobValueDollars.min, L.avgJobValueDollars.max),
    closeRatePct: num(raw.closeRatePct, DEFAULT_INPUT.closeRatePct, L.closeRatePct.min, L.closeRatePct.max),
    recoveryPct: num(raw.recoveryPct, DEFAULT_INPUT.recoveryPct, L.recoveryPct.min, L.recoveryPct.max),
  };
}

/** The plan we compare against: the cheapest one sold. */
export const COMPARE_PLAN = PLANS.backup;

export function calculateMissedCallRevenue(raw: Partial<Record<keyof CalculatorInput, unknown>>): CalculatorResult {
  const input = normalizeInput(raw);
  const missedCallsPerMonth = input.missedCallsPerWeek * WEEKS_PER_MONTH;
  const lostCustomersPerMonth = missedCallsPerMonth * (input.closeRatePct / 100);
  const lostMonthlyCents = Math.round(lostCustomersPerMonth * input.avgJobValueDollars * 100);
  const recoveredMonthlyCents = Math.round(lostMonthlyCents * (input.recoveryPct / 100));
  const planMonthlyCents = COMPARE_PLAN.monthlyPriceCents;
  const planYearlyCents = planMonthlyCents * YEARLY_MONTHS_CHARGED;
  const netMonthlyCents = recoveredMonthlyCents - planMonthlyCents;
  return {
    input,
    missedCallsPerMonth,
    lostCustomersPerMonth,
    lostMonthlyCents,
    lostYearlyCents: lostMonthlyCents * 12,
    recoveredMonthlyCents,
    recoveredYearlyCents: recoveredMonthlyCents * 12,
    planName: COMPARE_PLAN.name,
    planMonthlyCents,
    planYearlyCents,
    netMonthlyCents,
    netYearlyCents: recoveredMonthlyCents * 12 - planYearlyCents,
    breakEvenCustomersPerMonth:
      input.avgJobValueDollars > 0 ? Math.ceil(planMonthlyCents / (input.avgJobValueDollars * 100)) : null,
  };
}

/** The result as plain text — the email body and the on-page summary share it. */
export function breakdownText(r: CalculatorResult, fmt: (cents: number) => string): string {
  const i = r.input;
  const lines = [
    `Your numbers: ${i.missedCallsPerWeek} missed calls a week, ${fmt(i.avgJobValueDollars * 100)} per customer, ${i.closeRatePct}% become customers.`,
    "",
    `Missed calls a month: about ${Math.round(r.missedCallsPerMonth)}`,
    `Customers those calls would have become: about ${r.lostCustomersPerMonth.toFixed(1)} a month`,
    `Revenue at risk: ${fmt(r.lostMonthlyCents)} a month · ${fmt(r.lostYearlyCents)} a year`,
    "",
    `If FrontDesk wins back ${i.recoveryPct}% of them (your assumption, not a promise): ${fmt(r.recoveredMonthlyCents)} a month.`,
    `${r.planName} is ${fmt(r.planMonthlyCents)} a month — it pays for itself with ${r.breakEvenCustomersPerMonth ?? "—"} extra customer${r.breakEvenCustomersPerMonth === 1 ? "" : "s"} a month.`,
  ];
  return lines.join("\n");
}
