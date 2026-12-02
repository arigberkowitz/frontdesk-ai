import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The message a caller leaves is saved on the live call, once. A repeated
 * take_message (the model fixing a number) refines that lead; it never files a
 * duplicate, never blanks what was already captured, and an emergency flag is
 * never downgraded.
 */

let existing: Record<string, unknown> | undefined;
const inserted: Array<Record<string, unknown>> = [];
const updated: Array<Record<string, unknown>> = [];
const locks: unknown[] = [];

const tx = {
  execute: async (q: unknown) => void locks.push(q),
  select: () => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({ limit: async () => (existing ? [existing] : []) }),
      }),
    }),
  }),
  insert: () => ({
    values: (v: Record<string, unknown>) => ({
      returning: async () => {
        inserted.push(v);
        return [{ id: "lead-new", createdAt: new Date(), ...v }];
      },
    }),
  }),
  update: () => ({
    set: (v: Record<string, unknown>) => ({
      where: () => ({
        returning: async () => {
          updated.push(v);
          return [{ ...existing, ...v }];
        },
      }),
    }),
  }),
};
vi.mock("@/db", () => ({ db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } }));

const { upsertLeadForCall } = await import("@/lib/data/leads");

const input = (over: Record<string, unknown> = {}) =>
  ({
    callId: "call-1",
    name: "Pat",
    phone: "+14155550100",
    reason: "Leaking sink",
    message: null,
    service: null,
    urgency: null,
    budget: null,
    serviceAddress: null,
    status: "new",
    ...over,
  }) as never;

beforeEach(() => {
  existing = undefined;
  inserted.length = 0;
  updated.length = 0;
  locks.length = 0;
});

describe("upsertLeadForCall", () => {
  it("saves the message immediately when there is none yet", async () => {
    const r = await upsertLeadForCall("c1", input());
    expect(r.created).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ clientId: "c1", callId: "call-1", name: "Pat" });
  });

  it("serialises concurrent tool calls for the same call with a lock", async () => {
    await upsertLeadForCall("c1", input());
    expect(locks).toHaveLength(1);
  });

  it("a second take_message for the same call updates the lead instead of duplicating it", async () => {
    existing = { id: "lead-1", callId: "call-1", name: "Pat", phone: "+14155550100", reason: "Leaking sink", urgency: null };
    const r = await upsertLeadForCall("c1", input({ phone: "+14155550199", message: "Call after 5" }));
    expect(r.created).toBe(false);
    expect(inserted).toEqual([]);
    expect(updated).toEqual([{ phone: "+14155550199", message: "Call after 5" }]);
  });

  it("blank values from the repeat never erase what the first call captured", async () => {
    existing = { id: "lead-1", callId: "call-1", name: "Pat", phone: "+14155550100", reason: "Leaking sink", service: "Plumbing" };
    const r = await upsertLeadForCall("c1", input({ name: null, reason: "  ", service: null }));
    expect(r.created).toBe(false);
    expect(updated).toEqual([]); // nothing new to write
  });

  it("a repeat that is the same message writes nothing", async () => {
    existing = { id: "lead-1", callId: "call-1", name: "Pat", phone: "+14155550100", reason: "Leaking sink" };
    const r = await upsertLeadForCall("c1", input());
    expect(r).toMatchObject({ created: false, escalated: false });
    expect(updated).toEqual([]);
  });

  it("flags when a repeat turns the message into an emergency", async () => {
    existing = { id: "lead-1", callId: "call-1", name: "Pat", phone: "+14155550100", reason: "Leaking sink", urgency: null };
    const r = await upsertLeadForCall("c1", input({ urgency: "EMERGENCY — gas smell" }));
    expect(r).toMatchObject({ created: false, escalated: true });
  });

  it("never downgrades an emergency", async () => {
    existing = { id: "lead-1", callId: "call-1", name: "Pat", phone: "+14155550100", reason: "Leaking sink", urgency: "EMERGENCY — gas" };
    const r = await upsertLeadForCall("c1", input({ urgency: "this week", message: "extra detail" }));
    expect(updated).toEqual([{ message: "extra detail" }]);
    expect(r.escalated).toBe(false);
  });

  it("without a call, the same number shortly after is the same message", async () => {
    existing = { id: "lead-1", callId: null, phone: "+14155550100", name: "Pat", reason: "Leaking sink" };
    const r = await upsertLeadForCall("c1", input({ callId: null, message: "more" }));
    expect(r.created).toBe(false);
    expect(updated).toEqual([{ message: "more" }]);
  });
});
