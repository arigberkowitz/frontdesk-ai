import { beforeEach, describe, expect, it, vi } from "vitest";

/** Returning-caller lookup against a real (in-process) Postgres with the full schema. */

vi.mock("@/db", async () => (await import("../../../test/helpers/pglite-db")).pgliteDb());

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { getReturningCallerFacts, getReturningCallerVariables } = await import("./callers");

const NOW = new Date("2026-12-02T15:00:00.000Z"); // Wed 10:00 AM New York
const HOUR = 3_600_000;
let clientId = "";
let otherClientId = "";
let serviceId = "";

async function appt(phone: string, startAt: Date, status: "booked" | "cancelled" | "confirmed" = "booked", cid = clientId) {
  await db.insert(schema.appointments).values({
    clientId: cid,
    customerName: "Sam Rivera",
    customerPhone: phone,
    serviceId,
    startAt,
    status,
  });
}

beforeEach(async () => {
  await db.delete(schema.leads);
  await db.delete(schema.appointments);
  await db.delete(schema.calls);
  await db.delete(schema.services);
  await db.delete(schema.clients);
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const [c, o] = await db
    .insert(schema.clients)
    .values([
      { orgId: org!.id, name: "Mission Plumbing", status: "live", timezone: "America/New_York" },
      { orgId: org!.id, name: "Other Co", status: "live", timezone: "America/New_York" },
    ])
    .returning();
  clientId = c!.id;
  otherClientId = o!.id;
  const [svc] = await db.insert(schema.services).values({ clientId, name: "Drain cleaning" }).returning();
  serviceId = svc!.id;
});

describe("getReturningCallerFacts / getReturningCallerVariables", () => {
  it("finds the name, prior calls and the next non-cancelled appointment, matching on the last ten digits", async () => {
    await db.insert(schema.calls).values({
      clientId,
      retellCallId: "c1",
      fromNumber: "+1 (415) 555-0123",
      startAt: new Date(NOW.getTime() - 48 * HOUR),
    });
    await appt("415-555-0123", new Date(NOW.getTime() + 24 * HOUR), "cancelled");
    await appt("4155550123", new Date(NOW.getTime() + 6 * 24 * 3 * HOUR));
    await appt("+14155550123", new Date(NOW.getTime() + 30 * HOUR), "confirmed");

    const facts = (await getReturningCallerFacts(clientId, "+14155550123", NOW))!;
    expect(facts.name).toBe("Sam Rivera");
    expect(facts.priorCalls).toBe(1);
    expect(facts.upcoming?.serviceName).toBe("Drain cleaning");
    // The earliest live one (30h out), not the cancelled one, not the far one.
    expect(facts.upcoming?.startAt.getTime()).toBe(NOW.getTime() + 30 * HOUR);

    const vars = (await getReturningCallerVariables(clientId, "+14155550123", NOW))!;
    expect(vars.returning_caller).toBe("yes");
    expect(vars.caller_context).toContain("Name on file: Sam.");
    expect(vars.caller_context).toContain("Next appointment: tomorrow at 4:00 PM (Drain cleaning).");
  });

  it("includes the last enquiry from a recent message", async () => {
    await db.insert(schema.leads).values({
      clientId,
      name: "Pat",
      phone: "+14155550177",
      service: "Water heater",
      createdAt: new Date(NOW.getTime() - 3 * 24 * HOUR),
    });
    const vars = (await getReturningCallerVariables(clientId, "+14155550177", NOW))!;
    expect(vars.caller_context).toContain("Name on file: Pat.");
    expect(vars.caller_context).toContain("Last enquiry: Water heater.");
  });

  it("never shares another business's history for the same number", async () => {
    await appt("+14155550123", new Date(NOW.getTime() + 24 * HOUR), "booked", clientId);
    expect(await getReturningCallerVariables(otherClientId, "+14155550123", NOW)).toBeNull();
  });

  it("a new caller gets nothing", async () => {
    expect(await getReturningCallerVariables(clientId, "+14155559999", NOW)).toBeNull();
  });

  it("withheld, anonymous or short caller IDs are never looked up", async () => {
    await appt("+14155550123", new Date(NOW.getTime() + 24 * HOUR));
    for (const from of [null, undefined, "", "anonymous", "unknown", "+266696687", "123"]) {
      expect(await getReturningCallerFacts(clientId, from, NOW)).toBeNull();
      expect(await getReturningCallerVariables(clientId, from, NOW)).toBeNull();
    }
  });
});
