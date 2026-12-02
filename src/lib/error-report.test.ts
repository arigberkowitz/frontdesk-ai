import { beforeEach, describe, expect, it, vi } from "vitest";

const { captureException, flush } = vi.hoisted(() => ({
  captureException: vi.fn(),
  flush: vi.fn(async () => true),
}));
vi.mock("@sentry/nextjs", () => ({ captureException, flush }));

import { flushErrorReports, reportCaught, safeExtra, toReportableError } from "@/lib/error-report";
import { logger } from "@/lib/logger";

beforeEach(() => {
  captureException.mockReset();
  flush.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("toReportableError", () => {
  it("keeps the real Error (and its stack)", () => {
    const e = new Error("boom");
    expect(toReportableError("x.failed", { error: e })).toBe(e);
  });
  it("builds one from the log line and the caught message", () => {
    expect(toReportableError("webhook.retell.failed", { error: "db down" }).message).toBe(
      "webhook.retell.failed: db down",
    );
    expect(toReportableError("just.a.msg").message).toBe("just.a.msg");
  });
});

describe("safeExtra", () => {
  it("keeps primitives, clips long strings, drops objects (PII-safe)", () => {
    const out = safeExtra({ a: 1, b: true, c: "x".repeat(500), d: { phone: "+1555" }, e: null });
    expect(out).toMatchObject({ a: 1, b: true, e: null });
    expect((out!.c as string).length).toBeLessThan(250);
    expect(out).not.toHaveProperty("d");
  });
});

describe("reportCaught", () => {
  it("sends to Sentry with a stable fingerprint per kind of failure (and per route)", () => {
    reportCaught("error", "cron.threw", { route: "digest", error: "x" });
    const [err, ctx] = captureException.mock.calls[0];
    expect(err).toBeInstanceOf(Error);
    expect(ctx.fingerprint).toEqual(["cron.threw", "digest"]);
    expect(ctx.level).toBe("error");
  });
  it("never throws into the caller", () => {
    captureException.mockImplementation(() => {
      throw new Error("sentry down");
    });
    expect(() => reportCaught("error", "x")).not.toThrow();
  });
  it("flush is best effort", async () => {
    flush.mockRejectedValueOnce(new Error("nope"));
    await expect(flushErrorReports()).resolves.toBeUndefined();
  });
});

// The point of the whole change: the ~100 existing logger.error call sites
// (all of them caught errors) now reach Sentry.
describe("logger → Sentry", () => {
  it("logger.error reports", () => {
    logger.error("stripe.webhook.failed", { error: "bad sig" });
    expect(captureException).toHaveBeenCalledTimes(1);
  });
  it("logger.warn reports only when it carries a caught error", () => {
    logger.warn("cron.unauthorized", { route: "x", hadHeader: false });
    expect(captureException).not.toHaveBeenCalled();
    logger.warn("stripe.webhook.agent_resync_failed", { clientId: "c", error: "retell 500" });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0][1].level).toBe("warning");
  });
  it("info and debug never report", () => {
    logger.info("a", { error: "x" });
    logger.debug("b", { error: "x" });
    expect(captureException).not.toHaveBeenCalled();
  });
  it("logs a real Error with its message and stack instead of {}", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    logger.error("x", { error: new Error("kaboom") });
    expect(String(log.mock.calls.at(-1)?.[0])).toContain("kaboom");
  });
});
