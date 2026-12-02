import { describe, expect, it, vi } from "vitest";
import { ensureProduct, productIdFor, type ProductStore } from "./stripe-products";

const missing = () => Object.assign(new Error("No such product"), { code: "resource_missing" });

function store(over: Partial<ProductStore["products"]> = {}): ProductStore & { products: Record<string, ReturnType<typeof vi.fn>> } {
  return {
    products: {
      retrieve: vi.fn(async (id: string) => ({ id, active: true })),
      create: vi.fn(async (p: { id: string }) => ({ id: p.id })),
      update: vi.fn(async () => ({})),
      ...over,
    },
  } as never;
}

describe("productIdFor", () => {
  it("is stable and Stripe-safe", () => {
    expect(productIdFor("pro", "year")).toBe("frontdesk_pro_year");
    expect(productIdFor("setup_fee")).toBe("frontdesk_setup_fee");
    expect(productIdFor("Weird Key!", "month")).toBe("frontdesk_weird_key__month");
  });
});

describe("ensureProduct", () => {
  it("reuses an existing product without creating anything", async () => {
    const s = store();
    expect(await ensureProduct(s, { id: "frontdesk_pro_month", name: "Pro" })).toBe("frontdesk_pro_month");
    expect(s.products.create).not.toHaveBeenCalled();
  });

  it("creates it once, with the given id and tax code, when it doesn't exist", async () => {
    const s = store({ retrieve: vi.fn(async () => { throw missing(); }) });
    await ensureProduct(s, { id: "frontdesk_pro_month", name: "Pro", taxCode: "txcd_1" });
    expect(s.products.create).toHaveBeenCalledWith({ id: "frontdesk_pro_month", name: "Pro", tax_code: "txcd_1" });
  });

  it("survives losing a creation race", async () => {
    const s = store({
      retrieve: vi.fn(async () => { throw missing(); }),
      create: vi.fn(async () => { throw Object.assign(new Error("exists"), { code: "resource_already_exists" }); }),
    });
    expect(await ensureProduct(s, { id: "frontdesk_pro_month", name: "Pro" })).toBe("frontdesk_pro_month");
  });

  it("brings back an archived product instead of making a new one", async () => {
    const s = store({ retrieve: vi.fn(async (id: string) => ({ id, active: false })) });
    await ensureProduct(s, { id: "frontdesk_pro_month", name: "Pro" });
    expect(s.products.update).toHaveBeenCalledWith("frontdesk_pro_month", { active: true });
    expect(s.products.create).not.toHaveBeenCalled();
  });

  it("does not swallow real Stripe failures", async () => {
    const s = store({ retrieve: vi.fn(async () => { throw Object.assign(new Error("boom"), { code: "api_error" }); }) });
    await expect(ensureProduct(s, { id: "x", name: "X" })).rejects.toThrow("boom");
    expect(s.products.create).not.toHaveBeenCalled();
  });
});
