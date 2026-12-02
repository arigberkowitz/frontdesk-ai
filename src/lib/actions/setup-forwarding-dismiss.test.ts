import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/data/setup", () => ({ getClientSetupStatus: vi.fn() }));
vi.mock("@/lib/agents/setup-check", () => ({ checkSetupReadiness: vi.fn() }));
vi.mock("@/lib/data/setup-review", () => ({ markSetupReviewed: vi.fn() }));
vi.mock("@/lib/provision", () => ({ ensureTollfreeNumberSafely: vi.fn() }));
const { requireClientEditor, assertClientInOrg } = vi.hoisted(() => ({
  requireClientEditor: vi.fn(),
  assertClientInOrg: vi.fn(async () => {}),
}));
vi.mock("@/lib/auth-guard", () => ({ requireClientEditor }));
vi.mock("@/lib/data/clients", () => ({ assertClientInOrg }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { dismissForwardingChangeAction } = await import("./setup");

async function client(setupFlags: typeof schema.clients.$inferInsert["setupFlags"]) {
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const [c] = await db.insert(schema.clients).values({ orgId: org!.id, name: "Nick's", setupFlags }).returning();
  return { org: org!, c: c! };
}
const form = (clientId: string) => {
  const f = new FormData();
  f.set("clientId", clientId);
  return f;
};
const flags = async (id: string) => (await db.query.clients.findFirst({ where: eq(schema.clients.id, id) }))?.setupFlags;

beforeEach(async () => {
  requireClientEditor.mockReset();
  assertClientInOrg.mockClear();
  await db.delete(schema.clients);
});

describe("dismissForwardingChangeAction", () => {
  it("marks the notice dismissed and keeps everything else in setup_flags", async () => {
    const { org, c } = await client({
      featuresReviewed: true,
      forwardingChange: { at: "2026-12-01T00:00:00Z", kind: "to_rescue", mode: "missed_only" },
    });
    requireClientEditor.mockResolvedValue({ ok: true, user: { orgId: org.id } });
    const r = await dismissForwardingChangeAction({ ok: false }, form(c.id));
    expect(r.ok).toBe(true);
    const f = await flags(c.id);
    expect(f?.featuresReviewed).toBe(true);
    expect(f?.forwardingChange?.dismissedAt).toBeTruthy();
    expect(f?.forwardingChange).toMatchObject({ kind: "to_rescue", mode: "missed_only" });
  });

  it("does nothing (and invents no notice) when there isn't one", async () => {
    const { org, c } = await client({ featuresReviewed: true });
    requireClientEditor.mockResolvedValue({ ok: true, user: { orgId: org.id } });
    await dismissForwardingChangeAction({ ok: false }, form(c.id));
    expect(await flags(c.id)).toEqual({ featuresReviewed: true });
  });

  it("refuses someone who can't edit this business", async () => {
    const { c } = await client({ forwardingChange: { at: "2026-12-01T00:00:00Z", kind: "to_rescue", mode: "missed_only" } });
    requireClientEditor.mockResolvedValue({ ok: false, error: "No access" });
    const r = await dismissForwardingChangeAction({ ok: false }, form(c.id));
    expect(r.ok).toBe(false);
    expect((await flags(c.id))?.forwardingChange?.dismissedAt).toBeUndefined();
  });
});
