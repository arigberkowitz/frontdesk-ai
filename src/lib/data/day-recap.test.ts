import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { getDayRecapFacts, claimDayRecap, finishDayRecap } = await import("./day-recap");
const { dayRecapWindow } = await import("@/lib/day-recap");

const ORG = "00000000-0000-4000-8000-000000000001";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SVC_PRICED = "11111111-1111-4111-8111-111111111111";
const SVC_FROM = "22222222-2222-4222-8222-222222222222";
// 7:30pm EST on Dec 2 2026. Local "today" = Dec 2 05:00Z → Dec 3 05:00Z.
const NOW = new Date("2026-12-03T00:30:00Z");
const W = dayRecapWindow(NOW, "America/New_York");
const at = (iso: string) => new Date(iso);

beforeEach(async () => {
  await db.delete(schema.notifications);
  await db.delete(schema.appointments);
  await db.delete(schema.leads);
  await db.delete(schema.calls);
  await db.delete(schema.services);
  await db.delete(schema.clients);
  await db.delete(schema.organizations);
  await db.insert(schema.organizations).values({ id: ORG, name: "House agency", kind: "agency" });
  await db.insert(schema.clients).values([
    { id: A, orgId: ORG, name: "Acme", timezone: "America/New_York" },
    { id: B, orgId: ORG, name: "Other", timezone: "America/New_York" },
  ]);
  await db.insert(schema.services).values([
    { id: SVC_PRICED, clientId: A, name: "Drain clear", priceCents: 12_000 },
    { id: SVC_FROM, clientId: A, name: "Water heater", priceCents: 50_000, priceFrom: true },
  ]);
});

const call = (clientId: string, n: string, startAt: Date, over: Record<string, unknown> = {}) =>
  db.insert(schema.calls).values({ clientId, retellCallId: `r_${n}`, fromNumber: "+14155550100", startAt, direction: "inbound", ...over });

describe("getDayRecapFacts", () => {
  it("counts only today's inbound calls for this business, minus spam", async () => {
    await call(A, "1", at("2026-12-02T15:00:00Z"));
    await call(A, "2", at("2026-12-02T20:00:00Z"), { outcome: "spam" });
    await call(A, "3", at("2026-12-02T22:00:00Z"), { outcome: "booked" });
    await call(A, "yesterday", at("2026-12-02T04:00:00Z")); // 11pm Dec 1 local
    await call(A, "outbound", at("2026-12-02T16:00:00Z"), { direction: "outbound" });
    await call(B, "other", at("2026-12-02T15:00:00Z"));
    const f = await getDayRecapFacts({ id: A }, W);
    expect(f?.calls).toBe(2);
  });

  it("values bookings from real service prices only; 'starts at' and unpriced are not counted as money", async () => {
    const mk = (n: string, over: Record<string, unknown>) =>
      db.insert(schema.appointments).values({
        clientId: A,
        customerName: n,
        customerPhone: "+14155550100",
        startAt: at("2026-12-05T15:00:00Z"),
        endAt: at("2026-12-05T16:00:00Z"),
        createdAt: at("2026-12-02T18:00:00Z"),
        ...over,
      });
    await mk("one", { serviceId: SVC_PRICED });
    await mk("two", { serviceId: SVC_PRICED });
    await mk("three", { serviceId: SVC_FROM });
    await mk("four", { serviceId: null });
    await mk("cancelled", { serviceId: SVC_PRICED, status: "cancelled" });
    await mk("made yesterday", { serviceId: SVC_PRICED, createdAt: at("2026-12-01T18:00:00Z") });
    const f = await getDayRecapFacts({ id: A }, W);
    expect(f).toMatchObject({ booked: 4, bookedValueCents: 24_000, unpricedBookings: 2 });
  });

  it("call-backs: open messages only, urgent first, scoped to this business", async () => {
    const lead = (over: Record<string, unknown>) =>
      db.insert(schema.leads).values({
        clientId: A,
        name: "Sam",
        phone: "+14155550100",
        reason: "Quote",
        status: "new",
        createdAt: at("2026-12-02T18:00:00Z"),
        ...over,
      });
    await lead({ name: "Newest", createdAt: at("2026-12-02T22:00:00Z") });
    await lead({ name: "Urgent", reason: "gas leak, emergency", createdAt: at("2026-12-02T14:00:00Z") });
    await lead({ name: "Handled", status: "contacted" });
    await lead({ name: "Replied", lastReplyAt: at("2026-12-02T19:00:00Z") });
    await lead({ name: "Ancient", createdAt: at("2026-11-01T18:00:00Z") });
    await db.insert(schema.leads).values({ clientId: B, name: "Not mine", phone: "+14155550199", status: "new" });
    const f = await getDayRecapFacts({ id: A }, W);
    expect(f?.callbackCount).toBe(2);
    expect(f?.callbacks.map((c) => c.name)).toEqual(["Urgent", "Newest"]);
  });
});

describe("the per-day claim", () => {
  it("one text per business per local day, atomically", async () => {
    const [a, b] = await Promise.all([claimDayRecap(A, "2026-12-02", "+1415"), claimDayRecap(A, "2026-12-02", "+1415")]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await claimDayRecap(B, "2026-12-02", "+1415")).toBeTruthy(); // another business is independent
    expect(await claimDayRecap(A, "2026-12-03", "+1415")).toBeTruthy(); // next day is fresh
  });

  it("a failed or skipped send releases the day for a later slot", async () => {
    const id = (await claimDayRecap(A, "2026-12-02", "+1415"))!;
    await finishDayRecap(id, { status: "failed", dayKey: "2026-12-02", body: "", recipients: [], error: "x" });
    const retry = await claimDayRecap(A, "2026-12-02", "+1415");
    expect(retry).toBeTruthy();
    await finishDayRecap(retry!, { status: "sent", dayKey: "2026-12-02", body: "hi", recipients: ["+1415"] });
    expect(await claimDayRecap(A, "2026-12-02", "+1415")).toBeNull();
  });
});
