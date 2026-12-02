import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  send: vi.fn(async (..._a: unknown[]): Promise<{ data: { id: string }; error: null }> => ({ data: { id: "e1" }, error: null })),
  env: { RESEND_API_KEY: "re_x", RESEND_FROM: "FrontDesk <hi@frontdeskai.company>", SUPPORT_EMAIL: "", BUSINESS_POSTAL_ADDRESS: "" },
}));

vi.mock("server-only", () => ({}));
vi.mock("twilio", () => ({ default: () => ({}) }));
vi.mock("resend", () => ({ Resend: class { emails = { send: m.send }; } }));
vi.mock("./env", () => ({
  env: m.env,
  integrations: { twilio: () => false, resend: () => true },
  webhookUrl: (p: string) => `https://app.test${p}`,
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./data/sms-messages", () => ({ recordOutboundSms: vi.fn() }));

import { notifier } from "./notifier";

beforeEach(() => {
  m.send.mockClear();
  m.env.SUPPORT_EMAIL = "";
  m.env.BUSINESS_POSTAL_ADDRESS = "";
});

const sent = () => m.send.mock.calls[0][0] as Record<string, unknown>;

describe("notifier.sendEmail compliance", () => {
  it("sets List-Unsubscribe and the unsubscribe footer on every email", async () => {
    await notifier.sendEmail({ to: "o@biz.com", subject: "Hi", html: "<p>Hello</p>", text: "Hello" });
    expect((sent().headers as Record<string, string>)["List-Unsubscribe"]).toBe(
      "<mailto:support@frontdeskai.company?subject=Unsubscribe>",
    );
    expect(sent().html).toContain("unsubscribe");
    expect(sent().text).toContain("unsubscribe");
  });

  it("uses the configured support address and prints the configured postal address", async () => {
    m.env.SUPPORT_EMAIL = "help@acme.test";
    m.env.BUSINESS_POSTAL_ADDRESS = "PO Box 123, San Francisco, CA 94103";
    await notifier.sendEmail({ to: "o@biz.com", subject: "Hi", text: "Hello" });
    expect((sent().headers as Record<string, string>)["List-Unsubscribe"]).toContain("mailto:help@acme.test");
    expect(sent().text).toContain("PO Box 123, San Francisco, CA 94103");
  });

  it("does not fabricate an address when none is configured", async () => {
    await notifier.sendEmail({ to: "o@biz.com", subject: "Hi", text: "Hello" });
    expect(sent().text).not.toMatch(/FrontDesk AI ·/);
  });
});
