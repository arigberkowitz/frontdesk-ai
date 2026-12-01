import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatCurrencyCents } from "@/lib/format";
import {
  listedMonthlyPricesPhrase,
  planList,
  PLANS,
  YEARLY_MONTHS_CHARGED,
  yearlyCompareAtCents,
} from "./plans";

/** Former listed monthly prices, kept only as legacy amounts on each plan. */
const STALE_MONTHLY_CENTS = [14_900, 30_000, 50_000];

const SALES_FILES = [
  "sales/onepager.html",
  "sales/outreach-scripts.md",
  "sales/service-agreement.md",
] as const;

describe("listed prices", () => {
  it("are $199 / $399 / $599 a month, with no setup fee", () => {
    expect(planList().map((p) => p.monthlyPriceCents)).toEqual([19_900, 39_900, 59_900]);
    expect(planList().every((p) => p.setupFeeCents === 0)).toBe(true);
  });

  it("names the three listed prices in order for marketing copy", () => {
    expect(listedMonthlyPricesPhrase()).toBe("$199, $399, or $599");
  });

  it("yearly is two months free, and the compare-at price is 12 months", () => {
    expect(YEARLY_MONTHS_CHARGED).toBe(10);
    expect(PLANS.backup.monthlyPriceCents * YEARLY_MONTHS_CHARGED).toBe(199_000);
    expect(yearlyCompareAtCents(PLANS.pro)).toBe(59_900 * 12);
  });
});

describe("sales copy stays in lockstep with PLANS", () => {
  it("mentions every listed plan price and none of the retired list prices", () => {
    for (const rel of SALES_FILES) {
      const text = readFileSync(resolve(process.cwd(), rel), "utf8");
      for (const plan of planList()) {
        expect(text, `${rel} should name ${plan.name}`).toContain(plan.name);
        expect(text, `${rel} should show ${plan.name}'s price`).toContain(
          formatCurrencyCents(plan.monthlyPriceCents),
        );
      }
      for (const cents of STALE_MONTHLY_CENTS) {
        const monthly = formatCurrencyCents(cents);
        const yearly = formatCurrencyCents(cents * YEARLY_MONTHS_CHARGED);
        expect(text, `${rel} still has retired list price ${monthly}`).not.toContain(monthly);
        expect(text, `${rel} still has retired yearly price ${yearly}`).not.toContain(yearly);
      }
    }
  });

  it("describes yearly billing as YEARLY_MONTHS_CHARGED months' price", () => {
    const agreement = readFileSync(resolve(process.cwd(), "sales/service-agreement.md"), "utf8");
    expect(agreement).toContain(`${YEARLY_MONTHS_CHARGED} months' price`);
  });
});
