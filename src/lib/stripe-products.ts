/**
 * One Stripe Product per thing we sell, created once and reused forever.
 *
 * Checkout's fallback (no pre-made Price configured) used to send an inline
 * `price_data.product_data`, and Stripe creates a brand-new Product for every
 * such line item — so every checkout, and every in-app plan change, left
 * another orphan "FrontDesk AI — Pro (monthly)" product in the dashboard.
 *
 * Instead the Product gets a deterministic id (`frontdesk_<plan>_<interval>`;
 * Stripe lets you choose a product id) and the inline price points at it with
 * `price_data.product`. First use creates it; every later use retrieves it.
 * A race between two first uses is harmless: the loser's create fails with
 * "already exists" and falls through to the retrieve.
 */

/** The slice of the Stripe client this module needs — keeps it unit-testable. */
export interface ProductStore {
  products: {
    retrieve(id: string): Promise<{ id: string; active?: boolean }>;
    create(params: { id: string; name: string; tax_code?: string }): Promise<{ id: string }>;
    update(id: string, params: { active: boolean }): Promise<unknown>;
  };
}

/** Stripe product ids may hold letters, digits, `_` and `-`. */
export function productIdFor(key: string, interval?: "month" | "year"): string {
  const safe = `${key}${interval ? `_${interval}` : ""}`.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return `frontdesk_${safe}`;
}

function errCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null ? (err as { code?: string }).code : undefined;
}

/**
 * The id of the reusable Product for `key`, creating it on first use.
 * An archived product (someone cleaned up the dashboard) is brought back.
 */
export async function ensureProduct(
  stripe: ProductStore,
  opts: { id: string; name: string; taxCode?: string },
): Promise<string> {
  try {
    const existing = await stripe.products.retrieve(opts.id);
    if (existing.active === false) await stripe.products.update(opts.id, { active: true });
    return opts.id;
  } catch (err) {
    if (errCode(err) !== "resource_missing") throw err;
  }
  try {
    const created = await stripe.products.create({
      id: opts.id,
      name: opts.name,
      ...(opts.taxCode ? { tax_code: opts.taxCode } : {}),
    });
    return created.id;
  } catch (err) {
    // Another request created it between our retrieve and create.
    if (errCode(err) === "resource_already_exists") return opts.id;
    throw err;
  }
}
