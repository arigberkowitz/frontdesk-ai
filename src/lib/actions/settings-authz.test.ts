import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Two owner settings forms (Hours, Guidelines) must refuse a signed-in owner
 * of business A who posts business B's clientId. Self-serve signups all live
 * in one house-agency org, so an org-only check would let this through.
 */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("@/lib/agent-publish", () => ({
  applyClientEdit: vi.fn(async () => "synced"),
  withSyncNote: (m: string) => m,
}));
vi.mock("@/lib/data/setup-review", () => ({ markSetupReviewed: vi.fn(async () => {}) }));

let session: { userId: string | null } = { userId: null };
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => session,
  currentUser: async () => null,
}));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { saveHoursAction } = await import("./hours");
const { saveGuidelinesAction } = await import("./guidelines");
const { listHours } = await import("@/lib/data/hours");
const { eq } = await import("drizzle-orm");

const ORG = "00000000-0000-4000-8000-000000000001";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type Role = "operator" | "client_admin" | "client_viewer";
async function addUser(email: string, role: Role, clientId: string | null) {
  const [u] = await db
    .insert(schema.users)
    .values({ orgId: ORG, clerkUserId: `clerk_${email}`, email, role, clientId })
    .returning();
  return u!;
}
function as(u: { clerkUserId: string | null }) {
  session = { userId: u.clerkUserId };
}
function fd(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

function hoursForm(clientId: string, open = "09:00", close = "17:00") {
  const fields: Record<string, string> = { clientId };
  for (let d = 0; d < 7; d++) {
    if (d === 0) fields[`closed_${d}`] = "on";
    else {
      fields[`open_${d}`] = open;
      fields[`close_${d}`] = close;
    }
  }
  return fd(fields);
}

let ownerA: Awaited<ReturnType<typeof addUser>>;

beforeEach(async () => {
  session = { userId: null };
  await db.delete(schema.businessHours);
  await db.delete(schema.users);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG, name: "House agency", kind: "agency" });
  await db.insert(schema.clients).values([
    { id: A, orgId: ORG, name: "Acme Dental", greeting: "Hi, thanks for calling Acme Dental." },
    { id: B, orgId: ORG, name: "Other Biz", greeting: "Hi, thanks for calling Other Biz." },
  ]);
  ownerA = await addUser("owner-a@acme.test", "client_admin", A);
  await addUser("owner-b@other.test", "client_admin", B);
});

describe("owner settings forms: tenant isolation", () => {
  it("Hours: owner A cannot change business B's hours", async () => {
    as(ownerA);
    const res = await saveHoursAction({ ok: false }, hoursForm(B, "10:00", "16:00"));
    expect(res.ok).toBe(false);
    expect(String(res.error ?? "")).toMatch(/access|Forbidden|don't have access/i);
    const hours = await listHours(B);
    expect(hours).toHaveLength(0);
  });

  it("Hours: owner A can change their own hours", async () => {
    as(ownerA);
    const res = await saveHoursAction({ ok: false }, hoursForm(A, "09:00", "17:00"));
    expect(res.ok).toBe(true);
    const hours = await listHours(A);
    expect(hours.length).toBe(7);
    const monday = hours.find((h) => h.dayOfWeek === 1);
    expect(monday?.openTime).toBe("09:00");
  });

  it("Guidelines: owner A cannot change business B's greeting", async () => {
    as(ownerA);
    const res = await saveGuidelinesAction(
      { ok: false },
      fd({ clientId: B, greeting: "Pwned by business A" }),
    );
    expect(res.ok).toBe(false);
    expect(String(res.error ?? "")).toMatch(/access|Forbidden|don't have access/i);
    const [row] = await db.select().from(schema.clients).where(eq(schema.clients.id, B));
    expect(row?.greeting).toBe("Hi, thanks for calling Other Biz.");
  });

  it("Guidelines: owner A can change their own greeting", async () => {
    as(ownerA);
    const res = await saveGuidelinesAction(
      { ok: false },
      fd({ clientId: A, greeting: "Thanks for calling Acme Dental, how can I help?" }),
    );
    expect(res.ok).toBe(true);
    const [row] = await db.select().from(schema.clients).where(eq(schema.clients.id, A));
    expect(row?.greeting).toMatch(/how can I help/);
  });
});
