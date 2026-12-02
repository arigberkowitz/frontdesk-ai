import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/db", async () => (await import("../../test/helpers/pglite-db")).pgliteDb());
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/env", () => ({ env: { APP_URL: "https://app.test" }, integrations: { resend: () => true } }));
const sendEmail = vi.fn(async (_m: { to: string; subject: string; text: string }) => ({ ok: true }) as { ok: boolean; skipped?: boolean; error?: string });
vi.mock("@/lib/notifier", () => ({ notifier: { sendEmail: (m: { to: string; subject: string; text: string }) => sendEmail(m) } }));

const { db } = await import("@/db");
const schema = await import("@/db/schema");
const { eq } = await import("drizzle-orm");
const { announceForwardingChange } = await import("./forwarding-change-run");

async function client(extra: Partial<typeof schema.clients.$inferInsert> = {}) {
  const [org] = await db.insert(schema.organizations).values({ name: "House", kind: "agency" }).returning();
  const [c] = await db
    .insert(schema.clients)
    .values({
      orgId: org!.id,
      name: "Nick's Barbershop",
      status: "live",
      retellPhoneNumber: "+14155550199",
      ownerEmail: "owner@biz.test",
      ...extra,
    })
    .returning();
  return c!;
}
const get = (id: string) => db.query.clients.findFirst({ where: eq(schema.clients.id, id) });

beforeEach(async () => {
  sendEmail.mockClear();
  sendEmail.mockResolvedValue({ ok: true });
  await db.delete(schema.clients);
});

describe("announceForwardingChange", () => {
  it("records the notice (for the portal banner) and emails the owner, keeping other flags", async () => {
    const c = await client({ setupFlags: { featuresReviewed: true } });
    await announceForwardingChange(c.id, {
      at: "2026-12-02T10:00:00.000Z",
      kind: "to_rescue",
      mode: "missed_only",
      number: "+14155550199",
    });
    const after = await get(c.id);
    expect(after?.setupFlags).toMatchObject({
      featuresReviewed: true,
      forwardingChange: { kind: "to_rescue", mode: "missed_only", at: "2026-12-02T10:00:00.000Z" },
    });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.to).toBe("owner@biz.test");
    expect(mail.subject).toMatch(/update your call forwarding/);
    expect(mail.text).toContain("(415) 555-0199");
  });

  it("a new number clears the remembered released number and names the old one", async () => {
    const c = await client({ setupFlags: { releasedNumber: "+14155550100", trialLapsedAt: undefined } });
    await announceForwardingChange(c.id, {
      at: "2026-12-02T10:00:00.000Z",
      kind: "new_number",
      mode: "all_calls",
      number: "+14155550199",
      oldNumber: "+14155550100",
    });
    const flags = (await get(c.id))?.setupFlags;
    expect(flags?.releasedNumber).toBeUndefined();
    expect(flags?.forwardingChange).toMatchObject({ kind: "new_number", oldNumber: "+14155550100" });
    expect(sendEmail.mock.calls[0]![0].subject).toMatch(/new FrontDesk number/);
    expect(sendEmail.mock.calls[0]![0].text).toContain("(415) 555-0100");
  });

  it("still records the banner when the owner has no email, and never throws when the email fails", async () => {
    const noEmail = await client({ ownerEmail: null });
    await announceForwardingChange(noEmail.id, { at: "2026-12-02T10:00:00.000Z", kind: "from_rescue", mode: "all_calls" });
    expect((await get(noEmail.id))?.setupFlags?.forwardingChange?.kind).toBe("from_rescue");
    expect(sendEmail).not.toHaveBeenCalled();

    sendEmail.mockResolvedValue({ ok: false, error: "resend down" });
    const c = await client();
    await expect(
      announceForwardingChange(c.id, { at: "2026-12-02T10:00:00.000Z", kind: "to_rescue", mode: "missed_only" }),
    ).resolves.toBeUndefined();
    expect((await get(c.id))?.setupFlags?.forwardingChange?.kind).toBe("to_rescue");
  });
});
