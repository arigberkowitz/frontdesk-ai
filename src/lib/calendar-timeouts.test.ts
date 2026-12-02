import { afterEach, describe, expect, it, vi } from "vitest";

/** Every calendar-side request carries a deadline: a hung provider can't hold a call. */
vi.mock("@/lib/env", () => ({
  env: { APP_URL: "https://app.test", GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" },
  integrations: { google: () => true },
}));

const { freeBusyRaw, insertEvent, deleteEvent, listEventSpans } = await import("@/lib/google-calendar");

afterEach(() => vi.unstubAllGlobals());

describe("Google Calendar requests have a time limit", () => {
  it("passes an abort signal on freeBusy, insert, delete and list", async () => {
    const f = vi.fn(async (_u: unknown, _i?: RequestInit) =>
      new Response(JSON.stringify({ id: "evt", calendars: {}, items: [] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", f);
    await freeBusyRaw("tok", ["primary"], "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    await insertEvent("tok", "primary", { summary: "x", start: "2026-01-01T10:00:00Z", end: "2026-01-01T11:00:00Z", timeZone: "UTC" });
    await deleteEvent("tok", "primary", "evt");
    await listEventSpans("tok", "primary", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
    expect(f).toHaveBeenCalledTimes(4);
    for (const [, init] of f.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("a request that hangs fails instead of waiting forever", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(20));
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
      ),
    );
    await expect(freeBusyRaw("tok", ["primary"], "a", "b")).rejects.toBeTruthy();
    vi.restoreAllMocks();
  });
});
