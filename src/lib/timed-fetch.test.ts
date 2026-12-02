import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_REQUEST_TIMEOUT_MS, timedFetch } from "@/lib/timed-fetch";

/** A fetch that never answers, but — like the real one — rejects when aborted. */
function hangingFetch() {
  return vi.fn((_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("timedFetch", () => {
  it("gives up on a calendar that never answers instead of holding the call open", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const started = Date.now();
    await expect(timedFetch("https://calendar.test/events", {}, 30)).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("honours a caller's own signal too", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const ctl = new AbortController();
    const p = timedFetch("https://calendar.test/events", { signal: ctl.signal }, 10_000);
    ctl.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
  });

  it("passes the response through and keeps the request init", async () => {
    const f = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", f);
    const res = await timedFetch("https://calendar.test/x", { method: "POST", body: "b" });
    expect(await res.text()).toBe("ok");
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("the default ceiling is short enough for a live call", () => {
    expect(CALENDAR_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(8_000);
  });
});
