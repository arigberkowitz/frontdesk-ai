import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

/** Settings → Phone & AI: the backup on-call number and the links the AI can text. Real (in-process) Postgres. */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/data/audit", () => ({ audit: vi.fn(async () => {}) }));
const guard = vi.hoisted(() => ({ ok: true }));
vi.mock("@/lib/auth-guard", () => ({
  requireClientEditor: async () =>
    guard.ok ? { ok: true, user: { id: "u1", orgId: "o1" } } : { ok: false, error: "Not allowed" },
}));
vi.mock("@/lib/data/clients", () => ({ assertClientInOrg: async () => {} }));
const applyClientEdit = vi.hoisted(() => vi.fn(async () => "synced" as const));
vi.mock("@/lib/agent-publish", () => ({
  applyClientEdit,
  withSyncNote: (m: string) => m,
}));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { setEmergencyAction } = await import("./trades");
const { setCallerLinksAction } = await import("./caller-links");

let clientId = "";
const form = (fields: Record<string, string | null>) => {
  const f = new FormData();
  f.set("clientId", clientId);
  for (const [k, v] of Object.entries(fields)) if (v !== null) f.set(k, v);
  return f;
};
const flags = () =>
  db
    .select({ f: schema.clients.setupFlags })
    .from(schema.clients)
    .where(eq(schema.clients.id, clientId))
    .then((r) => r[0]!.f);

beforeEach(async () => {
  guard.ok = true;
  applyClientEdit.mockClear();
  await db.delete(schema.clients);
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const [c] = await db
    .insert(schema.clients)
    .values({ orgId: org!.id, name: "Ace", status: "live", escalationNumber: "+13055550100", setupFlags: { forwardingDone: true } })
    .returning();
  clientId = c!.id;
});

describe("setEmergencyAction: backup on-call number", () => {
  it("saves a backup beside the primary, normalised, keeping other flags, and republishes the agent", async () => {
    const r = await setEmergencyAction({ ok: false }, form({ transfer247: "on", onCallNumber: "(305) 555-0199", backupNumber: "305-555-0188" }));
    expect(r.ok).toBe(true);
    expect((await flags()).emergency).toEqual({ transfer247: true, onCallNumber: "+13055550199", backupNumber: "+13055550188" });
    expect((await flags()).forwardingDone).toBe(true);
    expect(applyClientEdit).toHaveBeenCalledTimes(1);
  });

  it("the backup is optional", async () => {
    await setEmergencyAction({ ok: false }, form({ transfer247: "on", onCallNumber: "(305) 555-0199" }));
    expect((await flags()).emergency).toEqual({ transfer247: true, onCallNumber: "+13055550199", backupNumber: null });
  });

  it("refuses a bad number, or the same person twice (including the transfer number standing in as primary)", async () => {
    const bad = await setEmergencyAction({ ok: false }, form({ transfer247: "on", onCallNumber: "(305) 555-0199", backupNumber: "nope" }));
    expect(bad.fieldErrors?.backupNumber).toBeTruthy();
    const same = await setEmergencyAction({ ok: false }, form({ transfer247: "on", onCallNumber: "(305) 555-0199", backupNumber: "+1 305 555 0199" }));
    expect(same.fieldErrors?.backupNumber?.[0]).toMatch(/different number/);
    const sameAsTransfer = await setEmergencyAction({ ok: false }, form({ transfer247: "on", backupNumber: "(305) 555-0100" }));
    expect(sameAsTransfer.fieldErrors?.backupNumber?.[0]).toMatch(/different number/);
    expect((await flags()).emergency).toBeUndefined();
    expect(applyClientEdit).not.toHaveBeenCalled();
  });
});

describe("setCallerLinksAction", () => {
  it("saves validated https links (a bare domain gets https://) and pushes them to the live agent", async () => {
    const r = await setCallerLinksAction(
      { ok: false },
      form({ bookingUrl: "https://acme.com/book", photoUrl: "acme.com/photos", intakeUrl: "" }),
    );
    expect(r.ok).toBe(true);
    expect((await flags()).callerLinks).toEqual({ bookingUrl: "https://acme.com/book", photoUrl: "https://acme.com/photos" });
    expect((await flags()).forwardingDone).toBe(true);
    expect(applyClientEdit).toHaveBeenCalledTimes(1);
  });

  it("refuses an unsafe link with a field error and saves nothing", async () => {
    const r = await setCallerLinksAction(
      { ok: false },
      form({ bookingUrl: "http://acme.com/book", photoUrl: "https://localhost/x", intakeUrl: "https://ok.example.com/i" }),
    );
    expect(r.ok).toBe(false);
    expect(r.fieldErrors?.bookingUrl?.[0]).toMatch(/https/);
    expect(r.fieldErrors?.photoUrl).toBeTruthy();
    expect(r.fieldErrors?.intakeUrl).toBeUndefined();
    expect((await flags()).callerLinks).toBeUndefined();
    expect(applyClientEdit).not.toHaveBeenCalled();
  });

  it("clearing every field removes the links, so the AI stops offering them", async () => {
    await setCallerLinksAction({ ok: false }, form({ bookingUrl: "https://acme.com/book" }));
    const r = await setCallerLinksAction({ ok: false }, form({ bookingUrl: "", photoUrl: "", intakeUrl: "" }));
    expect(r.ok).toBe(true);
    expect((await flags()).callerLinks).toBeUndefined();
  });

  it("is refused for someone who can't edit this business", async () => {
    guard.ok = false;
    const r = await setCallerLinksAction({ ok: false }, form({ bookingUrl: "https://acme.com/book" }));
    expect(r.ok).toBe(false);
    expect((await flags()).callerLinks).toBeUndefined();
  });
});
