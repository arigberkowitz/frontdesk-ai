import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  claimed: new Set<string>(),
  create: vi.fn(async (..._a: unknown[]) => ({ sid: "SM1" })),
  release: vi.fn(async (_k: string) => undefined),
  twilioOn: true,
  suspended: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("resend", () => ({ Resend: class {} }));
vi.mock("twilio", () => ({ default: () => ({ messages: { create: m.create } }) }));
vi.mock("./env", () => ({
  env: { TWILIO_ACCOUNT_SID: "AC", TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+15550000000", OWNER_TEXTING_CONTROLS: false },
  integrations: { twilio: () => m.twilioOn, resend: () => false },
  webhookUrl: (p: string) => `https://x.test${p}`,
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./data/sms-messages", () => ({ recordOutboundSms: vi.fn(async () => undefined) }));
vi.mock("./data/sms-numbers", () => ({ getClientSmsNumber: async () => null }));
vi.mock("./operator/suspended-check", () => ({ isClientSuspended: async () => m.suspended }));
vi.mock("./data/sms-claims", () => ({
  claimSmsSend: async (k: string) => {
    if (m.claimed.has(k)) return false;
    m.claimed.add(k);
    return true;
  },
  releaseSmsClaim: (k: string) => m.release(k),
}));

import { notifier } from "./notifier";

beforeEach(() => {
  m.claimed.clear();
  m.create.mockClear();
  m.release.mockClear();
  m.twilioOn = true;
  m.suspended = false;
});

describe("notifier.sendSms idempotencyKey (double-fired scheduled jobs)", () => {
  it("sends once when the same keyed text is attempted twice", async () => {
    const msg = { to: "+14155550100", body: "Reminder", idempotencyKey: "appointment_reminder:a1:t", log: { clientId: "c1", kind: "appointment_reminder" } };
    const [a, b] = await Promise.all([notifier.sendSms(msg), notifier.sendSms(msg)]);
    expect(m.create).toHaveBeenCalledTimes(1);
    const dup = [a, b].find((r) => r.duplicate)!;
    expect(dup).toMatchObject({ ok: false, skipped: true, duplicate: true });
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
  });

  it("different keys both send", async () => {
    await notifier.sendSms({ to: "+14155550100", body: "a", idempotencyKey: "k1" });
    await notifier.sendSms({ to: "+14155550100", body: "a", idempotencyKey: "k2" });
    expect(m.create).toHaveBeenCalledTimes(2);
  });

  it("unkeyed texts are unaffected", async () => {
    await notifier.sendSms({ to: "+14155550100", body: "a" });
    await notifier.sendSms({ to: "+14155550100", body: "a" });
    expect(m.create).toHaveBeenCalledTimes(2);
  });

  it("gives the claim back when nothing left (company suspended) so a later run can try", async () => {
    m.suspended = true;
    const r = await notifier.sendSms({ to: "+14155550100", body: "a", idempotencyKey: "k3", log: { clientId: "c1", kind: "recall" } });
    expect(r.skipped).toBe(true);
    expect(r.duplicate).toBeUndefined();
    expect(m.release).toHaveBeenCalledWith("k3");
  });
});
