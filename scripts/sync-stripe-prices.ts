/**
 * Create (or reuse) Stripe Prices that match src/config/plans.ts.
 *
 * Safe to re-run: never deletes, archives, or edits an existing Price, and
 * never touches subscriptions. If an active USD Price already exists on the
 * product for the same amount and interval, it is reused.
 *
 * Run with the LIVE secret key (do not paste the key into a ticket or log):
 *   STRIPE_SECRET_KEY=sk_live_... npx tsx scripts/sync-stripe-prices.ts
 *
 * Options:
 *   --set-default   Set each product's default_price to the new monthly Price
 *   --allow-test    Allow a sk_test_ key (default refuses anything but live)
 *
 * Prints the STRIPE_PRICE_* IDs to put in Vercel. A production redeploy is
 * required after updating those env vars; checkout will keep using inline
 * prices until the named Price IDs match the list amounts.
 */
import Stripe from "stripe";
import { PLANS, planList, type PlanKey } from "../src/config/plans";
import { intervalPriceCents, type BillingInterval } from "../src/lib/stripe-prices";

const SAAS_TAX_CODE = "txcd_10103001";
const SOLD: PlanKey[] = planList().map((p) => p.key);
const INTERVALS: BillingInterval[] = ["month", "year"];

const key = process.env.STRIPE_SECRET_KEY?.trim();
const setDefault = process.argv.includes("--set-default");
const allowTest = process.argv.includes("--allow-test");

if (!key) {
  console.error("Set STRIPE_SECRET_KEY (use your LIVE key, sk_live_…). Aborting.");
  process.exit(1);
}
if (key.startsWith("sk_live_") === false && !allowTest) {
  console.error("Refusing a non-live key. Pass --allow-test to run against test mode.");
  process.exit(1);
}

const stripe = new Stripe(key);
const mode = key.startsWith("sk_live_") ? "LIVE" : "TEST";

function envName(plan: PlanKey, interval: BillingInterval): string {
  return `STRIPE_PRICE_${plan.toUpperCase()}_${interval === "year" ? "YEARLY" : "MONTHLY"}`;
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

type Product = Stripe.Product;

function matchProduct(products: Product[], planKey: PlanKey): Product | null {
  const plan = PLANS[planKey];
  const byMeta = products.filter((p) => p.metadata?.plan === planKey || p.metadata?.planKey === planKey);
  if (byMeta.length === 1) return byMeta[0]!;
  if (byMeta.length > 1) {
    throw new Error(`Multiple products have metadata.plan=${planKey}: ${byMeta.map((p) => p.id).join(", ")}`);
  }

  const name = plan.name.toLowerCase();
  const byName = products.filter((p) => {
    const n = p.name.toLowerCase();
    if (planKey === "backup") {
      return n.includes("missed-call rescue") || n.includes("missed call rescue") || n.endsWith(" rescue");
    }
    if (planKey === "starter") return n.includes("starter");
    if (planKey === "pro") {
      // Don't match "FrontDesk AI — Pro (yearly)" plus a generic product named
      // only "FrontDesk AI" — require the plan name.
      return /\bpro\b/.test(n) && !n.includes("scale");
    }
    return n.includes(name);
  });
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    // Prefer a canonical "FrontDesk AI — {plan}" product over checkout-created
    // "FrontDesk AI — {plan} (monthly)" leftovers if both exist.
    const canonical = byName.filter((p) => p.name === `FrontDesk AI — ${plan.name}`);
    if (canonical.length === 1) return canonical[0]!;
    throw new Error(
      `Ambiguous product match for ${plan.name}: ${byName.map((p) => `${p.id} (${p.name})`).join("; ")}`,
    );
  }
  return null;
}

async function allPages<T extends { id: string }>(
  list: (params: { limit: number; starting_after?: string }) => Promise<Stripe.ApiList<T>>,
): Promise<T[]> {
  const out: T[] = [];
  let startingAfter: string | undefined;
  do {
    const page = await list({ limit: 100, starting_after: startingAfter });
    out.push(...page.data);
    startingAfter = page.has_more ? page.data.at(-1)?.id : undefined;
  } while (startingAfter);
  return out;
}

async function main(): Promise<void> {
  console.log(`\nSyncing Stripe Prices in ${mode} mode to src/config/plans.ts…\n`);

  const products = (await allPages((params) => stripe.products.list({ ...params, active: true }))).filter(
    (p) => p.active,
  );
  const prices = await allPages((params) => stripe.prices.list({ ...params, active: true }));

  console.log(`Active products: ${products.length}. Active prices: ${prices.length}.`);

  const envLines: string[] = [];
  const created: string[] = [];
  const reused: string[] = [];

  for (const planKey of SOLD) {
    const plan = PLANS[planKey];
    let product = matchProduct(products, planKey);
    if (!product) {
      product = await stripe.products.create({
        name: `FrontDesk AI — ${plan.name}`,
        tax_code: SAAS_TAX_CODE,
        metadata: { plan: planKey },
      });
      products.push(product);
      console.log(`Created product ${product.id} (${product.name})`);
    } else {
      const updates: Stripe.ProductUpdateParams = {};
      if (!product.metadata?.plan) updates.metadata = { ...product.metadata, plan: planKey };
      if (!product.tax_code) updates.tax_code = SAAS_TAX_CODE;
      if (Object.keys(updates).length > 0) {
        product = await stripe.products.update(product.id, updates);
        console.log(`Updated product ${product.id} metadata/tax code`);
      } else {
        console.log(`Using product ${product.id} (${product.name}) for ${plan.name}`);
      }
    }

    let monthlyPriceId: string | null = null;

    for (const interval of INTERVALS) {
      const amount = intervalPriceCents(planKey, interval);
      const existing = prices.filter(
        (pr) =>
          pr.active &&
          (typeof pr.product === "string" ? pr.product : pr.product.id) === product.id &&
          pr.currency === "usd" &&
          pr.unit_amount === amount &&
          pr.recurring?.interval === interval &&
          (pr.recurring.interval_count ?? 1) === 1,
      );
      let price = existing[0];
      if (existing.length > 1) {
        console.log(
          `  note: ${existing.length} matching ${interval}ly prices at ${dollars(amount)} on ${product.id}; using ${price!.id}`,
        );
      }
      if (!price) {
        price = await stripe.prices.create({
          product: product.id,
          currency: "usd",
          unit_amount: amount,
          recurring: { interval },
          nickname: `${plan.name} ${interval}ly (${dollars(amount)})`,
          metadata: { plan: planKey, interval },
          tax_behavior: "exclusive",
        });
        prices.push(price);
        created.push(`${envName(planKey, interval)}=${price.id} ${dollars(amount)}/${interval}`);
        console.log(`  created ${interval}ly ${dollars(amount)} → ${price.id}`);
      } else {
        reused.push(`${envName(planKey, interval)}=${price.id} ${dollars(amount)}/${interval}`);
        console.log(`  reused  ${interval}ly ${dollars(amount)} → ${price.id}`);
      }
      envLines.push(`${envName(planKey, interval)}=${price.id}`);
      if (interval === "month") monthlyPriceId = price.id;
    }

    if (setDefault && monthlyPriceId && product.default_price !== monthlyPriceId) {
      await stripe.products.update(product.id, { default_price: monthlyPriceId });
      console.log(`  set default_price to ${monthlyPriceId}`);
    }
  }

  console.log("\nVercel env values (production). Do not delete the older Prices — existing subscriptions keep them.\n");
  for (const line of envLines) console.log(`  ${line}`);
  console.log(`\nCreated: ${created.length}. Reused: ${reused.length}.`);
  console.log(
    "\nTo update production (Secret env vars cannot be read back; this only writes):\n" +
      "  printf '%s' 'price_…' | vercel env update STRIPE_PRICE_<PLAN>_<INTERVAL> production \\\n" +
      "    --scope arigberkowitzs-projects --project frontdesk-ai\n" +
      "Then redeploy production so checkout picks up the new IDs. Preview has no STRIPE_PRICE_* vars today.\n",
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
