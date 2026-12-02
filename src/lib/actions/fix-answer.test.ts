import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Fix this answer" from a call transcript: saves the right answer to the
 * business's FAQ and re-syncs the live agent — and refuses anyone who isn't
 * an editor of THAT business, or a call that isn't that business's.
 */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
const applyClientEdit = vi.fn(async (..._a: unknown[]) => "synced");
vi.mock("@/lib/agent-publish", () => ({
  applyClientEdit: (...a: unknown[]) => applyClientEdit(...a),
  withSyncNote: (m: string, s: string) => (s === "synced" ? m : `${m} (not live)`),
}));
vi.mock("@/lib/data/setup-review", () => ({ markSetupReviewed: vi.fn(async () => {}) }));

let session: { userId: string | null } = { userId: null };
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => session,
  currentUser: async () => null,
}));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { fixAnswerFromCallAction } = await import("./fix-answer");
const { listKnowledge } = await import("@/lib/data/knowledge");

const ORG = "00000000-0000-4000-8000-000000000001";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CALL_A = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CALL_B = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

type Role = "operator" | "client_admin" | "client_viewer";
async function addUser(email: string, role: Role, clientId: string | null) {
  const [u] = await db
    .insert(schema.users)
    .values({ orgId: ORG, clerkUserId: `clerk_${email}`, email, role, clientId })
    .returning();
  return u!;
}
const as = (u: { clerkUserId: string | null }) => {
  session = { userId: u.clerkUserId };
};
function fd(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

let ownerA: Awaited<ReturnType<typeof addUser>>;
let viewerA: Awaited<ReturnType<typeof addUser>>;

beforeEach(async () => {
  session = { userId: null };
  applyClientEdit.mockClear();
  await db.delete(schema.knowledgeItems);
  await db.delete(schema.calls);
  await db.delete(schema.users);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG, name: "House agency", kind: "agency" });
  await db.insert(schema.clients).values([
    { id: A, orgId: ORG, name: "Acme Dental" },
    { id: B, orgId: ORG, name: "Other Biz" },
  ]);
  await db.insert(schema.calls).values([
    { id: CALL_A, clientId: A, retellCallId: "r_a", fromNumber: "+14155550100", startAt: new Date() },
    { id: CALL_B, clientId: B, retellCallId: "r_b", fromNumber: "+14155550101", startAt: new Date() },
  ]);
  ownerA = await addUser("owner-a@acme.test", "client_admin", A);
  viewerA = await addUser("viewer-a@acme.test", "client_viewer", A);
  await addUser("owner-b@other.test", "client_admin", B);
});

const form = (over: Record<string, string> = {}) =>
  fd({
    clientId: A,
    callId: CALL_A,
    question: "Do you take weekend appointments?",
    answer: "Yes — Saturdays 9 to 1.",
    ...over,
  });

describe("fixAnswerFromCallAction", () => {
  it("saves the corrected answer to the FAQ and re-syncs the live agent right away", async () => {
    as(ownerA);
    const res = await fixAnswerFromCallAction({}, form());
    expect(res.ok).toBe(true);
    const items = await listKnowledge(A);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      question: "Do you take weekend appointments?",
      answer: "Yes — Saturdays 9 to 1.",
      source: "manual",
      isActive: true,
    });
    expect(applyClientEdit).toHaveBeenCalledTimes(1);
    expect(applyClientEdit).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG }), A);
  });

  it("the same question again replaces the answer instead of adding a duplicate", async () => {
    as(ownerA);
    await fixAnswerFromCallAction({}, form());
    const res = await fixAnswerFromCallAction(
      {},
      form({ question: "  do you take weekend appointments  ", answer: "Saturdays 9 to noon." }),
    );
    expect(res.ok).toBe(true);
    const items = await listKnowledge(A);
    expect(items).toHaveLength(1);
    expect(items[0]?.answer).toBe("Saturdays 9 to noon.");
  });

  it("says so when the live agent couldn't be updated (the answer is still saved)", async () => {
    as(ownerA);
    applyClientEdit.mockResolvedValueOnce("failed");
    const res = await fixAnswerFromCallAction({}, form());
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/not live/);
    expect(await listKnowledge(A)).toHaveLength(1);
  });

  it("owner A cannot teach business B's AI", async () => {
    as(ownerA);
    const res = await fixAnswerFromCallAction({}, form({ clientId: B, callId: CALL_B }));
    expect(res.ok).toBe(false);
    expect(await listKnowledge(B)).toHaveLength(0);
    expect(applyClientEdit).not.toHaveBeenCalled();
  });

  it("a call from another business can't be used as the key into mine", async () => {
    as(ownerA);
    const res = await fixAnswerFromCallAction({}, form({ callId: CALL_B }));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/find that call/i);
    expect(await listKnowledge(A)).toHaveLength(0);
  });

  it("locked staff (no edit code) can't change what the AI says", async () => {
    as(viewerA);
    const res = await fixAnswerFromCallAction({}, form());
    expect(res.ok).toBe(false);
    expect(await listKnowledge(A)).toHaveLength(0);
  });

  it("signed-out and blank input are refused", async () => {
    expect((await fixAnswerFromCallAction({}, form())).ok).toBe(false);
    as(ownerA);
    const res = await fixAnswerFromCallAction({}, form({ answer: "   " }));
    expect(res.ok).toBe(false);
    expect(res.fieldErrors?.answer).toBeTruthy();
  });
});
