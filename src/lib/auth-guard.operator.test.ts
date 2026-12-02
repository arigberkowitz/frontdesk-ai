import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * requireOperator must mean "operator of the agency (or the platform owner)",
 * not "has users.role = operator". Real in-process Postgres.
 */

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
let clerkUserId = "user_1";
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: clerkUserId }),
  currentUser: async () => null,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
}));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { requireOperator, withEffectiveRole, userHasOperatorPowers } = await import("./auth-guard");

async function user(opts: { orgKind: "agency" | "business"; role: "operator" | "client_admin"; email?: string; clerk?: string }) {
  const [org] = await db.insert(schema.organizations).values({ name: "Org", kind: opts.orgKind }).returning();
  const [u] = await db
    .insert(schema.users)
    .values({
      orgId: org!.id,
      clerkUserId: opts.clerk ?? "user_1",
      email: opts.email ?? "someone@example.com",
      role: opts.role,
    })
    .returning();
  clerkUserId = u!.clerkUserId ?? "";
  return { org: org!, user: u! };
}

beforeEach(async () => {
  await db.delete(schema.users);
  await db.delete(schema.organizations);
});

describe("requireOperator", () => {
  it("lets an operator of an agency workspace through", async () => {
    const { user: u } = await user({ orgKind: "agency", role: "operator" });
    await expect(requireOperator()).resolves.toMatchObject({ id: u.id });
  });

  it("turns away a legacy self-serve 'operator' of their own business workspace", async () => {
    await user({ orgKind: "business", role: "operator", email: "owner@smallbiz.test" });
    await expect(requireOperator()).rejects.toThrow("REDIRECT:/portal");
  });

  it("turns away an owner (client_admin), even inside the agency", async () => {
    await user({ orgKind: "agency", role: "client_admin" });
    await expect(requireOperator()).rejects.toThrow("REDIRECT:/portal");
  });

  it("never locks out the platform owner: their workspace is governed as an agency", async () => {
    // arigberkowitz@gmail.com is the SUPER_ADMIN_EMAILS default; their business-kind
    // workspace is upgraded to an agency on sign-in.
    await user({ orgKind: "business", role: "operator", email: "arigberkowitz@gmail.com" });
    await expect(requireOperator()).resolves.toMatchObject({ email: "arigberkowitz@gmail.com" });
  });
});

describe("withEffectiveRole / userHasOperatorPowers", () => {
  it("downgrades a business workspace's operator to client_admin so the plan and number gates apply", async () => {
    const { user: u } = await user({ orgKind: "business", role: "operator" });
    expect(await userHasOperatorPowers(u)).toBe(false);
    expect((await withEffectiveRole(u)).role).toBe("client_admin");
  });

  it("keeps a real operator an operator, and leaves owners alone", async () => {
    const { user: op } = await user({ orgKind: "agency", role: "operator", clerk: "user_op" });
    expect(await userHasOperatorPowers(op)).toBe(true);
    expect((await withEffectiveRole(op)).role).toBe("operator");
    const { user: owner } = await user({ orgKind: "agency", role: "client_admin", clerk: "user_owner" });
    expect((await withEffectiveRole(owner)).role).toBe("client_admin");
  });
});
