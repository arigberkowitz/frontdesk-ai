import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PLANS } from "@/config/plans";

/**
 * The service agreement a customer signs and the Terms on the website must say
 * the same thing about money. They drifted: the agreement said a plan picked
 * during the trial "is first charged when the trial ends", the Terms (and the
 * code) charge at checkout and end the trial. These tests pin the facts that
 * both documents state, so editing one without the other fails here.
 */

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");
/** Plain lowercase text with JSX/HTML entities and line wraps flattened. */
const flat = (s: string) =>
  s
    .replace(/&rsquo;|&lsquo;|’|‘/g, "'")
    .replace(/&ldquo;|&rdquo;|“|”/g, '"')
    .replace(/\*\*/g, "")
    .replace(/\{" "\}/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();

const terms = flat(read("src/app/(legal)/terms/page.tsx"));
const agreement = flat(read("sales/service-agreement.md"));

const SHARED_BILLING_FACTS: [string, RegExp][] = [
  ["14-day free trial", /14[- ](day )?free/],
  ["no card during the trial", /(not|n't) ask for a card/],
  ["the trial is never charged", /never charged/],
  ["first period charged at checkout", /charged at checkout/],
  ["paying ends the trial", /paying ends the trial/],
  ["cancel anytime, service runs to the end of the paid period", /until the end of the period you('ve| have) paid for/],
  ["closing the account ends service and cancels immediately", /closing your account[^.]*(ends the service|cancels your plan immediately)/],
  ["no refund for the rest of the period on close", /no refund for the rest of that period/],
  ["fees non-refundable except where the law requires", /non-refundable[^.]*(except where (required by law|the law requires))/],
  ["30 days' notice of a price change", /30 days' notice/],
  ["California law", /california/],
  ["binding arbitration", /binding (individual )?arbitration/],
  ["liability capped at 12 months of fees", /(twelve|12) months/],
];

describe("service agreement vs Terms of Service", () => {
  it.each(SHARED_BILLING_FACTS)("both documents say: %s", (_label, re) => {
    expect(terms, "Terms page").toMatch(re);
    expect(agreement, "sales/service-agreement.md").toMatch(re);
  });

  it("the agreement no longer says the card is first charged when the trial ends", () => {
    expect(agreement).not.toMatch(/first charged when the trial ends/);
    expect(agreement).not.toMatch(/card is saved and first charged/);
  });

  it("the agreement defers to the Terms on a conflict", () => {
    expect(agreement).toMatch(/terms control/);
    expect(agreement).toContain("frontdeskai.company/terms");
  });

  it("neither document names a price that isn't in PLANS", () => {
    for (const text of [terms, agreement]) {
      for (const m of text.matchAll(/\$(\d{2,4})(?![\d,])/g)) {
        const dollars = Number(m[1]);
        const known = Object.values(PLANS).some((p) => p.monthlyPriceCents === dollars * 100);
        expect(known, `$${dollars} appears but is not a plan price`).toBe(true);
      }
    }
  });
});

describe("one-pager Pro labelling", () => {
  const onepager = read("sales/onepager.html");

  // The nightly review is `ai_improvement`, a Pro-only feature (plan-access.ts).
  it("sells the weekly self-improvement as Pro, not as standard", () => {
    const m = onepager.match(/<h3>[^]*?Gets smarter[^]*?<\/h3>\s*<p>([^]*?)<\/p>/);
    expect(m, "the 'Gets smarter' feature").toBeTruthy();
    const block = m![0];
    expect(block).toMatch(/tag-pro">Pro</);
    expect(block).toMatch(/On Pro/);
  });

  it("lists nightly call reviews under the Pro plan's blurb", () => {
    const pro = onepager.match(/class="plan featured"[^]*?<\/div>\s*<\/div>\s*<\/div>/)![0];
    expect(pro).toMatch(/nightly call reviews/);
  });

  it("the sales script doesn't demo it to everyone", () => {
    const scripts = read("sales/outreach-scripts.md");
    expect(scripts).toMatch(/Pro only/);
  });
});

describe("LAUNCH.md free pilots", () => {
  const launch = read("LAUNCH.md");
  it("tells you to comp a pilot, not run it on the 14-day trial", () => {
    expect(launch).toMatch(/free pilot as a \*\*comped\*\* business/);
    expect(launch).toMatch(/Don't run a pilot on the 14-day trial/);
    expect(launch).not.toMatch(/run a free pilot or invoice manually\s*\(`trial` status exists/);
  });
  it("explains what the trial would do to customer #1", () => {
    expect(launch).toMatch(/day 14/);
    expect(launch).toMatch(/day 17/);
  });
});
