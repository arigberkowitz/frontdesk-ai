import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Owners change things by text. The security question is WHO: only a business's
 * own alert phone, only that one business, never a customer or a stranger.
 */

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const applyClientEdit = vi.fn(async (..._a: unknown[]) => "synced" as string);
vi.mock("@/lib/agent-publish", () => ({ applyClientEdit: (...a: unknown[]) => applyClientEdit(...a) }));
vi.mock("@/lib/rebooking", () => ({ countAffectedByBlock: vi.fn(async () => 0) }));
const model = vi.fn(async (..._a: unknown[]) => null as unknown);
vi.mock("@/lib/agents/owner-text", () => ({ interpretOwnerText: (...a: unknown[]) => model(...a) }));
const anthropicOn = { on: false };
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return { ...real, integrations: { ...real.integrations, anthropic: () => anthropicOn.on } };
});

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { handleOwnerText, findOwnerClients } = await import("./owner-text-changes");
const { activeOwnerNotices } = await import("./owner-text-notices");
const { eq } = await import("drizzle-orm");

const ORG = "00000000-0000-4000-8000-000000000001";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWNER_A = "+14155550111";
const OWNER_B = "+14155550222";
const SHARED = "+14155559999";
// Wed Dec 2 2026, 10:00 in New York.
const NOW = new Date("2026-12-02T15:00:00Z");

const send = (body: string, over: Partial<{ from: string; to: string; sid: string }> = {}) =>
  handleOwnerText({
    from: over.from ?? OWNER_A,
    to: over.to ?? SHARED,
    body,
    messageSid: over.sid ?? `SM${Math.random().toString(36).slice(2)}`,
    now: NOW,
  });

async function flags(id: string) {
  const [row] = await db.select().from(schema.clients).where(eq(schema.clients.id, id));
  return row!.setupFlags;
}
const blocks = (id: string) => db.select().from(schema.availabilityBlocks).where(eq(schema.availabilityBlocks.clientId, id));

beforeEach(async () => {
  applyClientEdit.mockClear();
  applyClientEdit.mockResolvedValue("synced");
  model.mockClear();
  model.mockResolvedValue(null);
  anthropicOn.on = false;
  await db.delete(schema.availabilityBlocks);
  await db.delete(schema.auditLog);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG, name: "House agency", kind: "agency" });
  await db.insert(schema.clients).values([
    { id: A, orgId: ORG, name: "Acme Plumbing", timezone: "America/New_York", escalationNumber: OWNER_A },
    { id: B, orgId: ORG, name: "Other Biz", timezone: "America/New_York", escalationNumber: OWNER_B },
  ]);
});

describe("who may change things by text", () => {
  it("an unknown number can't change anything", async () => {
    const r = await send("Closed tomorrow", { from: "+14155550000" });
    expect(r).toEqual({ handled: false });
    expect(await blocks(A)).toHaveLength(0);
    expect(applyClientEdit).not.toHaveBeenCalled();
  });

  it("matches on the last ten digits however the number is formatted", async () => {
    await db.update(schema.clients).set({ escalationNumber: "(415) 555-0111" }).where(eq(schema.clients.id, A));
    expect((await findOwnerClients("+1 415 555 0111")).map((c) => c.id)).toEqual([A]);
    expect(await findOwnerClients("5550111")).toEqual([]);
    expect(await findOwnerClients("")).toEqual([]);
  });

  it("owner A's text only ever touches business A", async () => {
    const r = await send("Closed tomorrow", { from: OWNER_A });
    expect(r.handled).toBe(true);
    expect(await blocks(A)).toHaveLength(1);
    expect(await blocks(B)).toHaveLength(0);
    expect((await flags(B))?.ownerTextChanges).toBeUndefined();
    expect(applyClientEdit).toHaveBeenCalledTimes(1);
    expect(applyClientEdit).toHaveBeenCalledWith({ orgId: ORG }, A);
  });

  it("a number that's the alert phone of two businesses edits neither", async () => {
    await db.update(schema.clients).set({ escalationNumber: OWNER_A }).where(eq(schema.clients.id, B));
    const r = await send("Closed tomorrow");
    expect(r.handled && r.reply).toMatch(/more than one business/);
    expect(await blocks(A)).toHaveLength(0);
    expect(await blocks(B)).toHaveLength(0);
    expect(applyClientEdit).not.toHaveBeenCalled();
  });

  it("a text sent to ANOTHER business's own number is a customer text to them, not a command", async () => {
    await db.update(schema.clients).set({ smsNumber: "+14155557777" }).where(eq(schema.clients.id, B));
    const r = await send("Closed tomorrow", { from: OWNER_A, to: "+14155557777" });
    expect(r).toEqual({ handled: false });
    expect(await blocks(A)).toHaveLength(0);
  });

  it("a deleted business can't be edited", async () => {
    await db.update(schema.clients).set({ deletedAt: new Date() }).where(eq(schema.clients.id, A));
    expect(await send("Closed tomorrow")).toEqual({ handled: false });
  });

  it("ordinary texts from the owner's phone fall through to the normal flow", async () => {
    expect(await send("ok thanks!")).toEqual({ handled: false });
    expect(await send("yes")).toEqual({ handled: false });
    expect(await blocks(A)).toHaveLength(0);
    expect(applyClientEdit).not.toHaveBeenCalled();
  });
});

describe("closures", () => {
  it("'Closed tomorrow' blocks the whole local day, tells the AI, and confirms how to undo", async () => {
    const r = await send("Closed tomorrow");
    expect(r.handled && r.reply).toContain("Closed Thu, Dec 3");
    expect(r.handled && r.reply).toContain("UNDO");
    const [b] = await blocks(A);
    // Thu Dec 3 00:00 EST = 05:00Z through Fri Dec 4 00:00 EST.
    expect(b!.startsAt!.toISOString()).toBe("2026-12-03T05:00:00.000Z");
    expect(b!.endsAt!.toISOString()).toBe("2026-12-04T05:00:00.000Z");
    expect(b!.providerId).toBeNull();
    const notices = activeOwnerNotices(await flags(A), NOW);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/CLOSED all day on Thu, Dec 3/);
  });

  it("'Open until 4 today' blocks the rest of today", async () => {
    const r = await send("Open until 4 today");
    expect(r.handled && r.reply).toContain("Open until 4:00 PM on Wed, Dec 2");
    const [b] = await blocks(A);
    expect(b!.startsAt!.toISOString()).toBe("2026-12-02T21:00:00.000Z"); // 4pm EST
    expect(b!.endsAt!.toISOString()).toBe("2026-12-03T05:00:00.000Z");
  });

  it("a date range, and the same text twice isn't double-booked", async () => {
    await send("Closed Dec 24-26");
    const again = await send("Closed Dec 24-26");
    expect(again.handled && again.reply).toMatch(/Already set/);
    expect(await blocks(A)).toHaveLength(1);
  });

  it("refuses a closure that's already in the past", async () => {
    // "closed dec 1" rolls to next year; craft a past date through the model path instead.
    anthropicOn.on = true;
    model.mockResolvedValueOnce({ kind: "closed", startDate: "2026-11-30", endDate: "2026-11-30" });
    const r = await send("we were shut last Monday");
    expect(r.handled && r.reply).toMatch(/already past|isn't valid/);
    expect(await blocks(A)).toHaveLength(0);
  });

  it("says honestly when the live agent couldn't be updated", async () => {
    applyClientEdit.mockResolvedValueOnce("failed");
    const r = await send("Closed tomorrow");
    expect(r.handled && r.reply).toMatch(/couldn't update your live AI/);
    expect(await blocks(A)).toHaveLength(1); // still saved
  });
});

describe("notes, undo and clearing", () => {
  it("'We're out of the 2-hour package' tells the AI; 'we have it again' clears it", async () => {
    const r = await send("We're out of the 2-hour package");
    expect(r.handled && r.reply).toContain("Out of 2-hour package");
    expect(await blocks(A)).toHaveLength(0); // a note isn't a calendar block
    expect(activeOwnerNotices(await flags(A), NOW)[0]).toMatch(/unavailable: 2-hour package/);

    const back = await send("We have the 2-hour package again");
    expect(back.handled && back.reply).toMatch(/available again/);
    expect(activeOwnerNotices(await flags(A), NOW)).toEqual([]);
  });

  it("restocking something that was never marked out says so and changes nothing", async () => {
    const r = await send("gift cards are back");
    expect(r.handled && r.reply).toMatch(/don't have/);
    expect(applyClientEdit).not.toHaveBeenCalled();
  });

  it("UNDO removes the last change and its calendar block", async () => {
    await send("Closed tomorrow");
    await send("We're out of oil changes");
    await send("UNDO"); // removes the oil-change note
    expect(activeOwnerNotices(await flags(A), NOW)).toHaveLength(1);
    expect(await blocks(A)).toHaveLength(1);
    await send("UNDO"); // removes the closure
    expect(activeOwnerNotices(await flags(A), NOW)).toHaveLength(0);
    expect(await blocks(A)).toHaveLength(0);
    const none = await send("UNDO");
    expect(none.handled && none.reply).toMatch(/Nothing to undo/);
  });

  it("a replayed Twilio message (same MessageSid) doesn't undo twice", async () => {
    await send("Closed tomorrow");
    await send("We're out of oil changes");
    await send("UNDO", { sid: "SM_same" });
    const replay = await send("UNDO", { sid: "SM_same" });
    expect(replay).toEqual({ handled: true, reply: "" });
    expect(activeOwnerNotices(await flags(A), NOW)).toHaveLength(1); // the closure survived
  });

  it("BACK TO NORMAL clears everything; STATUS lists what's active", async () => {
    await send("Closed tomorrow");
    await send("We're out of oil changes");
    const status = await send("status");
    expect(status.handled && status.reply).toMatch(/Closed Thu, Dec 3.*Out of oil changes/);
    await send("back to normal");
    expect(activeOwnerNotices(await flags(A), NOW)).toEqual([]);
    expect(await blocks(A)).toHaveLength(0);
  });

  it("expired changes are ignored and dropped on the next change", async () => {
    const stale = {
      id: "old",
      kind: "note" as const,
      summary: "Out of widgets",
      notice: "stale",
      item: "widgets",
      createdAt: "2026-11-01T00:00:00Z",
      expiresAt: "2026-11-08T00:00:00Z",
    };
    await db.update(schema.clients).set({ setupFlags: { ownerTextChanges: [stale] } }).where(eq(schema.clients.id, A));
    expect(activeOwnerNotices(await flags(A), NOW)).toEqual([]);
    await send("We're out of oil changes");
    const list = (await flags(A))?.ownerTextChanges ?? [];
    expect(list.map((c) => c.id)).not.toContain("old");
    expect(list).toHaveLength(1);
  });

  it("other setup flags survive a texted change", async () => {
    await db.update(schema.clients).set({ setupFlags: { dailyBriefing: true } }).where(eq(schema.clients.id, A));
    await send("Closed tomorrow");
    const f = await flags(A);
    expect(f?.dailyBriefing).toBe(true);
    expect(f?.ownerTextChanges).toHaveLength(1);
  });
});

describe("the optional model helper", () => {
  it("only runs for a verified owner phone, when the parser didn't understand, and its answer is applied", async () => {
    anthropicOn.on = true;
    model.mockResolvedValueOnce({ kind: "closed", startDate: "2026-12-07", endDate: "2026-12-07" });
    const r = await send("shutting the shop the monday after next, family thing");
    expect(model).toHaveBeenCalledTimes(1);
    expect(r.handled && r.reply).toContain("Closed Mon, Dec 7");

    model.mockClear();
    await send("hello?", { from: "+14155550000" }); // a stranger never reaches the model
    expect(model).not.toHaveBeenCalled();
  });

  it("no model result → falls through, nothing changes", async () => {
    anthropicOn.on = true;
    expect(await send("thinking about maybe closing at some point")).toEqual({ handled: false });
    expect(await blocks(A)).toHaveLength(0);
  });

  it("never runs when the parser already understood the text", async () => {
    anthropicOn.on = true;
    await send("Closed tomorrow");
    expect(model).not.toHaveBeenCalled();
  });
});
